/**
 * The repository's policy checks, as functions over file text so `repo-policy.test.ts` can run each one over
 * the real tree and over a mutated copy that it must reject. Each returns one line per problem and an empty
 * list when the input complies. The policy covers pinned actions, minimal permissions, no secrets,
 * credential-free checkouts, a locked-down version job, the two publish jobs (each gated, each installing and
 * building nothing, each holding its one credential scope), exact pins, the licence and holder, the DCO, the
 * gate script, the changeset configuration and the export-ignore line for RELEASING.md.
 */
import { parse } from 'yaml';

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A workflow file parsed into the parts the checks read. */
export interface Workflow {
  readonly file: string;
  readonly text: string;
  readonly doc: Json;
}

export function parseWorkflow(file: string, text: string): Workflow {
  const doc: unknown = parse(text);
  if (!isRecord(doc)) throw new Error(`${file}: not a YAML mapping`);
  return { file, text, doc };
}

interface Step {
  readonly id?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Json;
  readonly env?: Json;
  readonly 'continue-on-error'?: unknown;
}

export interface Job {
  readonly id: string;
  readonly name?: unknown;
  readonly permissions?: unknown;
  readonly strategy?: unknown;
  readonly uses?: unknown;
  readonly env?: unknown;
  readonly continueOnError?: unknown;
  readonly if?: unknown;
  readonly needs?: unknown;
  readonly environment?: unknown;
  readonly outputs?: unknown;
  readonly steps: readonly Step[];
}

export function jobsOf(workflow: Workflow): Job[] {
  const jobs = workflow.doc.jobs;
  if (!isRecord(jobs)) return [];
  return Object.entries(jobs).map(([id, value]) => {
    const job = isRecord(value) ? value : {};
    const steps = Array.isArray(job.steps) ? (job.steps as Step[]) : [];
    return {
      id,
      name: job.name,
      permissions: job.permissions,
      strategy: job.strategy,
      uses: job.uses,
      env: job.env,
      continueOnError: job['continue-on-error'],
      if: job.if,
      needs: job.needs,
      environment: job.environment,
      outputs: job.outputs,
      steps,
    };
  });
}

const FULL_SHA_PIN = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const DIGEST_PIN = /^docker:\/\/[\w./-]+@sha256:[0-9a-f]{64}$/;

/**
 * Every `uses` is pinned: an action to a full commit SHA with a `# vX.Y.Z` comment, a docker image to a
 * digest with a `# X.Y.Z` comment. A tag, a branch, a short SHA, a local path or a missing or longer comment
 * is a problem. Two scans cover it. The parsed `uses` of every job and step (whatever its YAML spelling,
 * block or flow mapping) must be a SHA or digest pin. Then every non-comment line holding `uses:` must end
 * ` # vX.Y.Z` (SHA) or ` # X.Y.Z` (digest) exactly, with nothing after the version.
 */
export function actionPinProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const job of jobsOf(workflow)) {
    const values = [job.uses, ...job.steps.map((step) => step.uses)].filter(
      (value): value is string => value !== undefined
    );
    for (const value of values)
      if (!FULL_SHA_PIN.test(value) && !DIGEST_PIN.test(value))
        problems.push(
          `${workflow.file}: job ${job.id}: ${value} is not pinned to a full commit SHA or an image digest`
        );
  }
  for (const [index, line] of workflow.text.split('\n').entries()) {
    if (line.trimStart().startsWith('#')) continue;
    const target = /\buses:\s*['"]?([^'"\s#]+)/.exec(line)?.[1];
    if (target === undefined) continue;
    const where = `${workflow.file}:${String(index + 1)}`;
    if (DIGEST_PIN.test(target) && !/ # \d+\.\d+\.\d+$/.test(line))
      problems.push(`${where}: ${target} needs a "# X.Y.Z" comment`);
    if (FULL_SHA_PIN.test(target) && !/ # v\d+\.\d+\.\d+$/.test(line))
      problems.push(`${where}: ${target} needs a "# vX.Y.Z" comment`);
  }
  return problems;
}

/** The scopes a permissions block grants write to; a string block (`write-all`) is its own problem. */
function writeScopes(permissions: unknown): string[] | 'string-block' {
  if (typeof permissions === 'string') return 'string-block';
  if (!isRecord(permissions)) return [];
  return Object.entries(permissions)
    .filter(([, level]) => level === 'write')
    .map(([scope]) => scope);
}

/** The job that opens the version pull request, and the job that publishes to npm and to GitHub Packages. */
export const WRITER_JOB = 'version';
export const NPM_JOB = 'publish';
export const GITHUB_JOB = 'publish-github-packages';

/** The only job that may hold each write scope. `id-token` and `packages` may not appear on any other job. */
const SCOPE_OWNER: Readonly<Record<string, string>> = {
  contents: WRITER_JOB,
  'pull-requests': WRITER_JOB,
  'id-token': NPM_JOB,
  packages: GITHUB_JOB,
};

/**
 * Every workflow's top-level `permissions` is exactly `contents: read`; no job uses a string block; only the
 * `version` job holds `contents` and `pull-requests` write; `id-token` appears only on the `publish` job (the
 * npm one) and `packages` only on the `publish-github-packages` job, at any level, so a `read` grant of either
 * elsewhere is a problem too.
 */
export function permissionProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  const top = workflow.doc.permissions;
  if (!isRecord(top) || Object.keys(top).join() !== 'contents' || top.contents !== 'read')
    problems.push(`${workflow.file}: top-level permissions must be exactly "contents: read"`);
  for (const job of jobsOf(workflow)) {
    const scopes = writeScopes(job.permissions);
    if (scopes === 'string-block') {
      problems.push(`${workflow.file}: job ${job.id} uses a string permissions block`);
      continue;
    }
    if (isRecord(job.permissions)) {
      for (const scope of ['id-token', 'packages'])
        if (scope in job.permissions && SCOPE_OWNER[scope] !== job.id)
          problems.push(
            `${workflow.file}: job ${job.id} holds ${scope}; only ${String(SCOPE_OWNER[scope])} may`
          );
    }
    for (const scope of scopes) {
      if (scope === 'id-token' || scope === 'packages') continue;
      if (SCOPE_OWNER[scope] !== job.id)
        problems.push(`${workflow.file}: job ${job.id} holds ${scope}: write`);
    }
  }
  return problems;
}

/** Every path in a parsed YAML value whose key or string value mentions `secrets`. */
function secretsPaths(value: unknown, path: string): string[] {
  if (typeof value === 'string') return /\bsecrets\b/.test(value) ? [path] : [];
  if (Array.isArray(value))
    return value.flatMap((item, index) => secretsPaths(item, `${path}[${String(index)}]`));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => [
    ...(/\bsecrets\b/.test(key) ? [`${path}.${key}`] : []),
    ...secretsPaths(item, `${path}.${key}`),
  ]);
}

/**
 * No parsed key or string value in a workflow mentions `secrets`: dotted, indexed, `toJSON(secrets)`,
 * `secrets: inherit`, and the same inside a `run` block, even on a line that starts with `#` (GitHub still
 * substitutes a `${{ }}` expression there). YAML comments are not part of the parsed document, so a comment
 * may name the word.
 */
export function secretsProblems(workflow: Workflow): string[] {
  return secretsPaths(workflow.doc, '$').map(
    (path) => `${workflow.file}: reads secrets at ${path}`
  );
}

/** Every checkout step sets `persist-credentials: false`. */
export function checkoutProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const job of jobsOf(workflow)) {
    for (const step of job.steps) {
      if (!step.uses?.startsWith('actions/checkout@')) continue;
      if (step.with?.['persist-credentials'] !== false)
        problems.push(
          `${workflow.file}: job ${job.id} checks out without persist-credentials: false`
        );
    }
  }
  return problems;
}

/**
 * A job that holds a write scope installs only under `--ignore-scripts`: any `bun install`, `bun i` or
 * `bun add` in a step needs the flag as its own token (`--ignore-scripts-x` does not count).
 */
export function writerInstallProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const job of jobsOf(workflow)) {
    const scopes = writeScopes(job.permissions);
    if (scopes === 'string-block' || scopes.length === 0) continue;
    for (const step of job.steps) {
      const run = step.run ?? '';
      if (/\bbun\s+(?:install|i|add)\b/.test(run) && !/(?:^|\s)--ignore-scripts(?:\s|$)/.test(run))
        problems.push(
          `${workflow.file}: job ${job.id} holds a write scope and installs with scripts`
        );
    }
  }
  return problems;
}

/** An environment variable that carries a registry credential or points npm or bun at another registry. */
const REGISTRY_ENV = /^(?:NODE_AUTH_TOKEN|BUN_CONFIG_REGISTRY|npm_config_\w*registry\w*)$/i;

const registryEnvNames = (env: unknown): string[] =>
  isRecord(env) ? Object.keys(env).filter((key) => REGISTRY_ENV.test(key)) : [];

export const NPM_REGISTRY = 'https://registry.npmjs.org';
export const GITHUB_REGISTRY = 'https://npm.pkg.github.com';
/** The one value `NODE_AUTH_TOKEN` may take, and only on the release step of the GitHub Packages job. */
const RUN_TOKEN = '${{ github.token }}';

/**
 * No workflow, job or step hands an install a registry credential or redirect, and no step points setup-node
 * at a registry, except the two publish jobs: the contract packages install from public npm with no token.
 * The `env` of the workflow, of each job and of each step may not name `NODE_AUTH_TOKEN`,
 * `BUN_CONFIG_REGISTRY` or any `npm_config_*registry*` variable (either case), and no step may pass
 * `registry-url`. The exceptions: `publish` may pass `registry-url: https://registry.npmjs.org` and no token
 * (npm authenticates it by OIDC); `publish-github-packages` may pass `registry-url: https://npm.pkg.github.com`
 * and, on its release step only, `NODE_AUTH_TOKEN: ${{ github.token }}`.
 */
export function registryCredentialProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  for (const key of registryEnvNames(workflow.doc.env))
    problems.push(`${workflow.file}: workflow env sets ${key}`);
  for (const job of jobsOf(workflow)) {
    for (const key of registryEnvNames(job.env))
      problems.push(`${workflow.file}: job ${job.id} env sets ${key}`);
    const allowedRegistry =
      job.id === NPM_JOB ? NPM_REGISTRY : job.id === GITHUB_JOB ? GITHUB_REGISTRY : undefined;
    for (const step of job.steps) {
      for (const key of registryEnvNames(step.env)) {
        const allowed =
          job.id === GITHUB_JOB &&
          key === 'NODE_AUTH_TOKEN' &&
          step.env?.[key] === RUN_TOKEN &&
          isReleaseStep(step);
        if (!allowed) problems.push(`${workflow.file}: job ${job.id} sets ${key}`);
      }
      if (
        step.with !== undefined &&
        'registry-url' in step.with &&
        step.with['registry-url'] !== allowedRegistry
      )
        problems.push(`${workflow.file}: job ${job.id} sets registry-url`);
    }
  }
  return problems;
}

// A step that publishes a package or deploys a site, by command or by action. `scripts/release.ts` is the
// repository's own publish script, so a job that calls it by path is a release job too.
const RELEASE_RUN =
  /\b(npm|bun|pnpm|yarn)\s+(npm\s+)?publish\b|\bchangeset\s+publish\b|\brun\s+release\b|\bscripts\/release\.ts\b|\bwrangler\b|\baws\s+s3\b|\bgh-pages\b|\bnetlify\s+deploy\b|\bvercel\b|\bfirebase\s+deploy\b|\bgh\s+release\b|\bsurge\b/;
const RELEASE_ACTION =
  /^(actions\/deploy-pages|peaceiris\/actions-gh-pages|JamesIves\/github-pages-deploy-action|cloudflare\/[\w-]+|aws-actions\/[\w-]+|nwtgck\/actions-netlify|amondnet\/vercel-action|softprops\/action-gh-release)@/;

/** Whether a step publishes or deploys, by command, by action, or as a `changesets/action` with `publish`. */
export function isReleaseStep(step: Step): boolean {
  return (
    RELEASE_RUN.test(step.run ?? '') ||
    RELEASE_ACTION.test(step.uses ?? '') ||
    (step.uses?.startsWith('changesets/action@') === true && step.with?.publish !== undefined)
  );
}

/**
 * Whether a job publishes: it is named `publish` or `deploy`, it grants every write scope with a string block
 * other than `read-all`, it holds `id-token: write` or `packages: write`, or any step is a release step.
 */
export function isReleaseJob(job: Job): boolean {
  const permissions = job.permissions;
  return (
    job.id === 'publish' ||
    job.id === 'deploy' ||
    (typeof permissions === 'string' && permissions !== 'read-all') ||
    (isRecord(permissions) &&
      (permissions['id-token'] === 'write' || permissions.packages === 'write')) ||
    job.steps.some(isReleaseStep)
  );
}

const NPM_GATE = "vars.PUBLIC_RELEASE_ENABLED == 'true'";
/** The only repository whose workflow runs may open the version pull request or publish. */
export const RELEASE_REPOSITORY = 'NobleCloak/noblecloak-claude-agent-sdk-ts';
const REPOSITORY_GUARD = `github.repository == '${RELEASE_REPOSITORY}'`;
const PRIVATE_GATE = [REPOSITORY_GUARD, "vars.PRIVATE_PUBLISH_ENABLED == 'true'"] as const;
const NPM_JOB_IF = `${REPOSITORY_GUARD} && ${NPM_GATE} && needs.plan.outputs.has_unpublished == 'true'`;
const GITHUB_RELEASE_COMMAND = `bun --no-install scripts/release.ts --registry ${GITHUB_REGISTRY}`;

/**
 * The `&&` terms of a condition, or undefined when it holds an `||`, a negation or a grouping, any of which
 * could weaken the gate.
 */
function gateTerms(condition: unknown): string[] | undefined {
  const expression = (typeof condition === 'string' ? condition : '')
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .trim();
  if (/\|\||!(?!=)|[()]/.test(expression)) return undefined;
  return expression.split('&&').map((term) => term.trim());
}

/**
 * True when the job is gated. The npm gate (`vars.PUBLIC_RELEASE_ENABLED == 'true'`, alone or ANDed with other
 * terms) admits any release job. The private gate (both of its terms) admits a job only when every release step
 * in it is exactly `bun --no-install scripts/release.ts --registry https://npm.pkg.github.com`, so no other
 * command can be chained to it and it publishes to the GitHub registry only.
 */
export function isGated(job: Job): boolean {
  const terms = gateTerms(job.if);
  if (terms === undefined) return false;
  if (terms.includes(NPM_GATE)) return true;
  const releaseSteps = job.steps.filter(isReleaseStep);
  return (
    PRIVATE_GATE.every((term) => terms.includes(term)) &&
    releaseSteps.length > 0 &&
    releaseSteps.every((step) => (step.run ?? '').trim() === GITHUB_RELEASE_COMMAND)
  );
}

/**
 * The `version`, `publish` and `publish-github-packages` jobs run only in the release repository: each job's
 * condition has `github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts'` as one of its `&&` terms.
 * Without it a run in any other repository under the NobleCloak organisation, a mirror or fork included, would
 * open a Version Packages pull request or publish, and the owner check `github.repository_owner == 'NobleCloak'`
 * is true in all of them.
 */
export function repositoryGuardProblems(workflow: Workflow): string[] {
  if (workflow.file !== 'publish.yml') return [];
  return jobsOf(workflow)
    .filter((job) => [WRITER_JOB, NPM_JOB, GITHUB_JOB].includes(job.id))
    .filter((job) => !(gateTerms(job.if) ?? []).includes(REPOSITORY_GUARD))
    .map((job) => `${workflow.file}: job ${job.id} does not run only in ${RELEASE_REPOSITORY}`);
}

/** Every release job of the workflow is gated (`isGated`). */
export function releaseGateProblems(workflow: Workflow): string[] {
  return jobsOf(workflow)
    .filter((job) => isReleaseJob(job) && !isGated(job))
    .map((job) => `${workflow.file}: release job ${job.id} is not gated`);
}

/**
 * A command that installs a package, downloads and runs one (`npx`, `bunx`, `npm exec`/`x`/`create`/`init`,
 * `pnpm dlx`, `yarn dlx`), or builds, so dependency or registry code could run beside a publish credential.
 */
export const INSTALL_OR_BUILD =
  /\b(bun|npm|pnpm|yarn)\s+(install|i|ci|add)\b|\b(npm|pnpm|yarn)\s+(exec|x|dlx|create|init)\b|\bbun\s+x\b|\bbunx\b|\bnpx\b|\bturbo\b|\brun\s+(build|pack:all)\b/;

const sameJson = (a: unknown, b: unknown): boolean => {
  const canon = (value: unknown): unknown =>
    isRecord(value)
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([x], [y]) => x.localeCompare(y))
            .map(([key, item]) => [key, canon(item)])
        )
      : value;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
};

/**
 * The shape of the jobs around the publish credential, in `publish.yml`. `pack` holds `contents: read` and
 * uploads `npm-packages`. `plan` holds `contents: read`, has no gate, environment or `needs`, runs only
 * `bun --no-install scripts/publish-plan.ts` and outputs `has_unpublished`. `publish-github-packages` needs
 * `pack`, is gated on the private gate, holds `packages: write`, sets setup-node to the GitHub registry and
 * scope `@noblecloak`, and runs only `bun --no-install scripts/release.ts --registry https://npm.pkg.github.com`.
 * `publish` needs `pack` and `plan`, is gated on the public gate and the plan's answer, runs in the
 * `npm-publish` environment, holds `id-token: write`, sets setup-node to npm and runs only `bun run release`.
 * Neither publish job nor the plan runs an install or a build, and both publish jobs download the
 * `npm-packages` artifact into `artifacts`.
 */
export function publishJobProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  const jobs = new Map(jobsOf(workflow).map((job) => [job.id, job]));
  const bad = (id: string, what: string): number =>
    problems.push(`${workflow.file}: job ${id} ${what}`);
  const runs = (job: Job): string[] =>
    job.steps.map((step) => step.run?.trim()).filter((run): run is string => run !== undefined);
  const step = (job: Job, action: string): Step | undefined =>
    job.steps.find((s) => s.uses?.startsWith(`${action}@`));
  for (const id of ['pack', 'plan', NPM_JOB, GITHUB_JOB]) if (!jobs.has(id)) bad(id, 'is missing');

  const pack = jobs.get('pack');
  if (pack !== undefined) {
    if (!sameJson(pack.permissions, { contents: 'read' }))
      bad('pack', 'must hold contents: read only');
    if (step(pack, 'actions/upload-artifact')?.with?.name !== 'npm-packages')
      bad('pack', 'does not upload npm-packages');
  }

  const plan = jobs.get('plan');
  if (plan !== undefined) {
    if (!sameJson(plan.permissions, { contents: 'read' }))
      bad('plan', 'must hold contents: read only');
    if (plan.if !== undefined || plan.environment !== undefined || plan.needs !== undefined)
      bad('plan', 'must have no if, environment or needs');
    if (!sameJson(runs(plan), ['bun --no-install scripts/publish-plan.ts']))
      bad('plan', 'must run only bun --no-install scripts/publish-plan.ts');
    if (plan.steps.find((s) => s.run !== undefined)?.id !== 'plan')
      bad('plan', 'must run the script in a step with id plan');
    if (!sameJson(plan.outputs, { has_unpublished: '${{ steps.plan.outputs.has_unpublished }}' }))
      bad('plan', 'must output has_unpublished from step plan');
    if (plan.steps.some(isReleaseStep)) bad('plan', 'must not publish');
  }

  const npm = jobs.get(NPM_JOB);
  if (npm !== undefined) {
    if (npm.environment !== 'npm-publish') bad(NPM_JOB, 'must run in the npm-publish environment');
    if (npm.if !== NPM_JOB_IF) bad(NPM_JOB, `must have if: ${NPM_JOB_IF}`);
    if (!sameJson(npm.needs, ['pack', 'plan'])) bad(NPM_JOB, 'must need pack and plan');
    if (!sameJson(npm.permissions, { contents: 'read', 'id-token': 'write' }))
      bad(NPM_JOB, 'must hold contents: read and id-token: write only');
    if (
      !sameJson(
        npm.steps.filter(isReleaseStep).map((s) => s.run),
        ['bun run release']
      )
    )
      bad(NPM_JOB, 'must release only with bun run release');
    if (step(npm, 'actions/setup-node')?.with?.['registry-url'] !== NPM_REGISTRY)
      bad(NPM_JOB, `must set setup-node registry-url to ${NPM_REGISTRY}`);
  }

  const github = jobs.get(GITHUB_JOB);
  if (github !== undefined) {
    if (github.if !== PRIVATE_GATE.join(' && '))
      bad(GITHUB_JOB, `must have if: ${PRIVATE_GATE.join(' && ')}`);
    if (github.needs !== 'pack') bad(GITHUB_JOB, 'must need pack');
    if (github.environment !== undefined) bad(GITHUB_JOB, 'must not name an environment');
    if (!sameJson(github.permissions, { contents: 'read', packages: 'write' }))
      bad(GITHUB_JOB, 'must hold contents: read and packages: write only');
    const release = github.steps.filter(isReleaseStep);
    if (
      !sameJson(
        release.map((s) => s.run),
        [GITHUB_RELEASE_COMMAND]
      )
    )
      bad(GITHUB_JOB, `must release only with ${GITHUB_RELEASE_COMMAND}`);
    const setup = step(github, 'actions/setup-node')?.with;
    if (setup?.['registry-url'] !== GITHUB_REGISTRY || setup.scope !== '@noblecloak')
      bad(GITHUB_JOB, `must set setup-node to ${GITHUB_REGISTRY} and scope @noblecloak`);
  }

  for (const job of [plan, npm, github]) {
    if (job === undefined) continue;
    if (runs(job).some((run) => INSTALL_OR_BUILD.test(run))) bad(job.id, 'installs or builds');
    if (job.id !== 'plan') {
      const download = step(job, 'actions/download-artifact')?.with;
      if (!sameJson(download, { name: 'npm-packages', path: 'artifacts' }))
        bad(job.id, 'does not download npm-packages into artifacts');
    }
  }
  return problems;
}

/** The release-process documents kept out of the published tree: `.gitattributes` marks each export-ignore. */
export const EXPORT_IGNORED = ['RELEASING.md', 'PROVENANCE.md'] as const;

/** `.gitattributes` keeps those documents out of the export (`git archive` honours `export-ignore`). */
export function exportIgnoreProblems(gitattributes: string): string[] {
  const lines = gitattributes.split('\n').map((line) => line.trim());
  return EXPORT_IGNORED.filter(
    (file) =>
      !lines.some((line) =>
        new RegExp(`^/?${file.replace('.', '\\.')}\\s+export-ignore$`).test(line)
      )
  ).map((file) => `.gitattributes: does not mark ${file} export-ignore`);
}

/** Every job has an explicit name, unique across the given workflows. */
export function jobNameProblems(workflows: readonly Workflow[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const workflow of workflows) {
    for (const job of jobsOf(workflow)) {
      if (typeof job.name !== 'string' || job.name === '') {
        problems.push(`${workflow.file}: job ${job.id} has no name`);
        continue;
      }
      const first = seen.get(job.name);
      if (first !== undefined)
        problems.push(`${workflow.file}: job ${job.id} repeats the name "${job.name}" of ${first}`);
      else seen.set(job.name, `${workflow.file}:${job.id}`);
    }
  }
  return problems;
}

/**
 * The CI gate job installs from the lockfile, runs the gate and the guard, and runs actionlint, with no
 * matrix and no `continue-on-error` on the job or any of its steps (anything but `false` lets a failure pass).
 */
export function ciProblems(workflow: Workflow): string[] {
  const problems: string[] = [];
  const gate = jobsOf(workflow).find((job) => job.id === 'gate');
  if (gate === undefined) return [`${workflow.file}: has no gate job`];
  if (gate.strategy !== undefined) problems.push(`${workflow.file}: gate has a matrix`);
  if (
    (gate.continueOnError !== undefined && gate.continueOnError !== false) ||
    gate.steps.some(
      (step) => step['continue-on-error'] !== undefined && step['continue-on-error'] !== false
    )
  )
    problems.push(`${workflow.file}: gate has continue-on-error`);
  const runs = gate.steps.map((step) => step.run?.trim());
  for (const command of ['bun install --frozen-lockfile', 'bun run gate', 'bun run guard'])
    if (!runs.includes(command)) problems.push(`${workflow.file}: gate does not run "${command}"`);
  if (!gate.steps.some((step) => step.uses?.startsWith('docker://rhysd/actionlint@')))
    problems.push(`${workflow.file}: gate does not run actionlint`);
  return problems;
}

const EXACT = /^\d+\.\d+\.\d+$/;
const BOUNDED = /^>=\d+\.\d+\.\d+ <\d+\.\d+\.\d+$/;
/** A workspace package that depends on another one of this repository (the example on the adapter). */
const WORKSPACE = 'workspace:*';

/**
 * Every dependency in a manifest is an exact version, except a bounded `>=x.y.z <a.b.c` range on a
 * `@noblecloak/*` package, and `workspace:*` on a `@noblecloak/*` package (a package of this repository, which a
 * private workspace package such as the example uses). A caret, a tilde, a tag or `*` is a problem.
 */
export function pinProblems(file: string, manifest: Json): string[] {
  const problems: string[] = [];
  for (const field of ['dependencies', 'devDependencies']) {
    const block = manifest[field];
    if (!isRecord(block)) continue;
    for (const [name, spec] of Object.entries(block)) {
      const value = typeof spec === 'string' ? spec : '';
      const ok =
        EXACT.test(value) ||
        (name.startsWith('@noblecloak/') && (BOUNDED.test(value) || value === WORKSPACE));
      if (!ok)
        problems.push(`${file}: ${field}.${name} is ${JSON.stringify(spec)}, not an exact version`);
    }
  }
  return problems;
}

/** `packageManager` pins an exact bun version. */
export function packageManagerProblems(manifest: Json): string[] {
  const value = manifest.packageManager;
  return typeof value === 'string' && /^bun@\d+\.\d+\.\d+$/.test(value)
    ? []
    : [`package.json: packageManager is ${JSON.stringify(value)}, not bun@x.y.z`];
}

/** `.node-version` pins an exact Node version, and `@types/node` is on the same major. */
export function nodeVersionProblems(nodeVersion: string, typesNode: unknown): string[] {
  const problems: string[] = [];
  const version = nodeVersion.trim();
  if (!EXACT.test(version)) problems.push(`.node-version is ${JSON.stringify(version)}, not x.y.z`);
  const major = version.split('.')[0];
  if (typeof typesNode !== 'string' || typesNode.split('.')[0] !== major)
    problems.push(`@types/node is ${String(typesNode)}, not on Node ${String(major)}`);
  return problems;
}

/** Every manifest is Apache-2.0 with author NobleCloak. */
export function licenseProblems(file: string, manifest: Json): string[] {
  const problems: string[] = [];
  if (manifest.license !== 'Apache-2.0') problems.push(`${file}: license is not Apache-2.0`);
  if (manifest.author !== 'NobleCloak') problems.push(`${file}: author is not NobleCloak`);
  return problems;
}

/** NOTICE names NobleCloak as the copyright holder. */
export function noticeProblems(file: string, text: string): string[] {
  return /^Copyright \d{4} NobleCloak$/m.test(text)
    ? []
    : [`${file}: does not name NobleCloak as the copyright holder`];
}

/** CONTRIBUTING.md requires a DCO sign-off and says there is no CLA. */
export function dcoProblems(contributing: string): string[] {
  const problems: string[] = [];
  if (!contributing.includes('Developer Certificate of Origin'))
    problems.push('CONTRIBUTING.md: does not name the Developer Certificate of Origin');
  if (!contributing.includes('Signed-off-by: '))
    problems.push('CONTRIBUTING.md: does not show the Signed-off-by line');
  return problems;
}

/** The root gate runs format:check, lint, typecheck and test through turbo, then the build. */
export function gateScriptProblems(manifest: Json): string[] {
  const scripts = isRecord(manifest.scripts) ? manifest.scripts : {};
  return scripts.gate === 'turbo run format:check lint typecheck test && bun run build'
    ? []
    : [`package.json: gate is ${JSON.stringify(scripts.gate)}, not the four checks then the build`];
}

/**
 * The changeset configuration keeps `access: restricted` and main as the base. The restricted setting is a
 * placeholder while the repository is private: the package's own `publishConfig.access` (`public`) is what a
 * publish uses, and this check does not read it. The repository uses no private registry.
 */
export function changesetProblems(config: Json): string[] {
  const problems: string[] = [];
  if (config.access !== 'restricted')
    problems.push(
      `.changeset/config.json: access is ${JSON.stringify(config.access)}, not restricted`
    );
  if (config.baseBranch !== 'main')
    problems.push(
      `.changeset/config.json: baseBranch is ${JSON.stringify(config.baseBranch)}, not main`
    );
  return problems;
}

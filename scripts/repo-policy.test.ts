import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { listWorkspacePackages } from './workspace.js';
import {
  actionPinProblems,
  changesetProblems,
  checkoutProblems,
  ciProblems,
  dcoProblems,
  exportIgnoreProblems,
  gateScriptProblems,
  GITHUB_REGISTRY,
  isGated,
  isReleaseJob,
  isReleaseStep,
  jobNameProblems,
  jobsOf,
  licenseProblems,
  nodeVersionProblems,
  noticeProblems,
  NPM_REGISTRY,
  packageManagerProblems,
  parseWorkflow,
  permissionProblems,
  pinProblems,
  publishJobProblems,
  registryCredentialProblems,
  releaseGateProblems,
  repositoryGuardProblems,
  secretsProblems,
  writerInstallProblems,
  type Workflow,
} from './repo-policy.js';

const ROOT = resolve(import.meta.dirname, '..');
type Json = Record<string, unknown>;

const text = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const json = (file: string): Json => JSON.parse(text(file)) as Json;

/** `source` with every `from` replaced by `to`; throws when `from` is absent, so a mutation always lands. */
function mutate(source: string, from: string, to: string): string {
  if (!source.includes(from)) throw new Error(`the mutation target is not in the source: ${from}`);
  return source.replaceAll(from, to);
}

const WORKFLOW_FILES = readdirSync(join(ROOT, '.github', 'workflows')).sort();
const workflows = (): Workflow[] =>
  WORKFLOW_FILES.map((file) => parseWorkflow(file, text(`.github/workflows/${file}`)));
const workflow = (
  file: 'ci.yml' | 'publish.yml',
  change?: (source: string) => string
): Workflow => {
  const source = text(`.github/workflows/${file}`);
  return parseWorkflow(file, change === undefined ? source : change(source));
};

describe('workflows', () => {
  it('the repository has exactly the ci and publish workflows', () => {
    expect(WORKFLOW_FILES).toEqual(['ci.yml', 'publish.yml']);
  });

  it('pins every action to a full SHA with a version comment, and every image to a digest', () => {
    for (const wf of workflows()) expect(actionPinProblems(wf), wf.file).toEqual([]);
  });

  it('rejects a tag, a short SHA, a missing comment, a local path and an unpinned image', () => {
    const checkout = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
    const cases: [string, string, RegExp][] = [
      ['a tag', 'actions/checkout@v7', /not pinned/],
      ['a short SHA', 'actions/checkout@3d3c42e # v7.0.1', /not pinned/],
      [
        'a missing comment',
        'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
        /needs a "# vX\.Y\.Z" comment/,
      ],
      ['a local path', './.github/actions/x', /not pinned/],
    ];
    for (const [label, replacement, expected] of cases) {
      const problems = actionPinProblems(
        workflow('ci.yml', (s) => mutate(s, checkout, replacement))
      );
      expect(problems.join('\n'), label).toMatch(expected);
    }
    const image = actionPinProblems(
      workflow('ci.yml', (s) =>
        mutate(
          s,
          'docker://rhysd/actionlint@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667 # 1.7.12',
          'docker://rhysd/actionlint:latest'
        )
      )
    );
    expect(image.join('\n')).toMatch(/not pinned/);
    const digestNoComment = actionPinProblems(
      workflow('ci.yml', (s) => mutate(s, ' # 1.7.12', ''))
    );
    expect(digestNoComment.join('\n')).toMatch(/needs a "# X\.Y\.Z" comment/);
  });

  it('rejects an unpinned action behind a multi-word comment, in a flow mapping, or on a job', () => {
    const checkout = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
    const multiWord = actionPinProblems(
      workflow('ci.yml', (s) => mutate(s, checkout, 'actions/checkout@main # tracks main'))
    );
    expect(multiWord.join('\n')).toMatch(/actions\/checkout@main is not pinned/);
    const flow = actionPinProblems(
      workflow('ci.yml', (s) =>
        mutate(s, '      - run: bun run guard', '      - { uses: actions/checkout@main }')
      )
    );
    expect(flow.join('\n')).toMatch(/actions\/checkout@main is not pinned/);
    const reusable = actionPinProblems(
      workflow('ci.yml', (s) =>
        mutate(
          s,
          '    name: gate\n',
          '    name: gate\n    uses: org/repo/.github/workflows/x.yml@main\n'
        )
      )
    );
    expect(reusable.join('\n')).toMatch(/job gate: org\/repo\/.*@main is not pinned/);
    const longerComment = actionPinProblems(
      workflow('ci.yml', (s) => mutate(s, checkout, `${checkout} and more`))
    );
    expect(longerComment.join('\n')).toMatch(/needs a "# vX\.Y\.Z" comment/);
  });

  it('every job has an explicit name, unique across workflows', () => {
    expect(jobNameProblems(workflows())).toEqual([]);
    const unnamed = workflow('ci.yml', (s) => mutate(s, '    name: gate\n', ''));
    expect(jobNameProblems([unnamed])).toEqual(['ci.yml: job gate has no name']);
    const repeated = workflow('publish.yml', (s) => mutate(s, 'name: publish pack', 'name: gate'));
    expect(jobNameProblems([workflow('ci.yml'), repeated])).toEqual([
      'publish.yml: job pack repeats the name "gate" of ci.yml:gate',
    ]);
  });

  it('keeps every top-level permission at contents: read, with write only on the three jobs that need it', () => {
    for (const wf of workflows()) expect(permissionProblems(wf), wf.file).toEqual([]);
    expect(jobsWithWrite(workflow('publish.yml'))).toEqual([
      'version',
      'publish-github-packages',
      'publish',
    ]);
    const scopes = (id: string): string[] =>
      Object.entries(
        (workflow('publish.yml').doc.jobs as Record<string, { permissions: Json }>)[id]
          ?.permissions ?? {}
      )
        .filter(([, level]) => level === 'write')
        .map(([scope]) => scope);
    expect(scopes('version')).toEqual(['contents', 'pull-requests']);
    expect(scopes('publish')).toEqual(['id-token']);
    expect(scopes('publish-github-packages')).toEqual(['packages']);
  });

  it('rejects write-all, a widened top level, and id-token, packages or another write scope on the wrong job', () => {
    const topLevel = 'permissions:\n  contents: read\n\nconcurrency:';
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, topLevel, 'permissions:\n  contents: read\n  id-token: write\n\nconcurrency:')
        )
      ).join('\n')
    ).toMatch(/top-level permissions must be exactly/);
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, topLevel, 'permissions: write-all\n\nconcurrency:')
        )
      ).join('\n')
    ).toMatch(/top-level permissions must be exactly/);
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n',
            '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions: write-all\n'
          )
        )
      )
    ).toEqual(['publish.yml: job pack uses a string permissions block']);
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n',
            '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write\n'
          )
        )
      )
    ).toEqual(['publish.yml: job pack holds contents: write']);
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '      contents: write\n      pull-requests: write\n',
            '      contents: write\n      pull-requests: write\n      id-token: write\n'
          )
        )
      ).join('\n')
    ).toMatch(/job version holds id-token; only publish may/);
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '      contents: write\n      pull-requests: write\n',
            '      contents: write\n      pull-requests: write\n      packages: write\n'
          )
        )
      ).join('\n')
    ).toMatch(/job version holds packages; only publish-github-packages may/);
    // A `read` grant of either scope on another job is refused too: `packages: read` would be a registry read.
    const packPermissions =
      '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n';
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, packPermissions, `${packPermissions}      packages: read\n`)
        )
      )
    ).toEqual(['publish.yml: job pack holds packages; only publish-github-packages may']);
    // Each publish job holds only its own scope: the npm job may not take `packages`, the GitHub job not `id-token`.
    const npmPermissions = '      contents: read\n      id-token: write\n';
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, npmPermissions, `${npmPermissions}      packages: write\n`)
        )
      )
    ).toEqual(['publish.yml: job publish holds packages; only publish-github-packages may']);
    const githubPermissions = '      contents: read\n      packages: write\n';
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, githubPermissions, `${githubPermissions}      id-token: write\n`)
        )
      )
    ).toEqual(['publish.yml: job publish-github-packages holds id-token; only publish may']);
    // Any other write scope on a publish job is refused: `pull-requests` belongs to the version job.
    expect(
      permissionProblems(
        workflow('publish.yml', (s) =>
          mutate(s, npmPermissions, `${npmPermissions}      pull-requests: write\n`)
        )
      )
    ).toEqual(['publish.yml: job publish holds pull-requests: write']);
  });

  it('reads no secrets, and the check finds every form of the context', () => {
    for (const wf of workflows()) expect(secretsProblems(wf), wf.file).toEqual([]);
    const dotted = workflow('ci.yml', (s) =>
      mutate(s, '      - run: bun run guard', '      - run: echo ${{ secrets.NPM }}')
    );
    expect(secretsProblems(dotted)).toHaveLength(1);
    const indexed = workflow('ci.yml', (s) =>
      mutate(s, '      - run: bun run guard', "      - run: echo ${{ secrets['NPM'] }}")
    );
    expect(secretsProblems(indexed)).toHaveLength(1);
    const whole = workflow('ci.yml', (s) =>
      mutate(s, '      - run: bun run guard', '      - run: echo ${{ toJSON(secrets) }}')
    );
    expect(secretsProblems(whole)).toHaveLength(1);
    const inherited = workflow('ci.yml', (s) =>
      mutate(s, '      - run: bun run guard', '        secrets: inherit')
    );
    expect(secretsProblems(inherited)).toHaveLength(1);
    const commented = workflow('ci.yml', (s) =>
      mutate(s, '      - run: bun run guard', '      # secrets.NPM')
    );
    expect(secretsProblems(commented)).toEqual([]);
    const inRunComment = workflow('ci.yml', (s) =>
      mutate(
        s,
        '      - run: bun run guard',
        '      - run: |\n          # ${{ secrets.NPM_TOKEN }}\n          bun run guard'
      )
    );
    expect(secretsProblems(inRunComment)).toHaveLength(1);
  });

  it('checks out without persisting credentials in every job', () => {
    for (const wf of workflows()) expect(checkoutProblems(wf), wf.file).toEqual([]);
    const persisted = workflow('publish.yml', (s) =>
      mutate(
        s,
        'persist-credentials: false\n          fetch-depth: 0',
        'persist-credentials: true\n          fetch-depth: 0'
      )
    );
    expect(checkoutProblems(persisted)).toEqual([
      'publish.yml: job version checks out without persist-credentials: false',
    ]);
    const missing = workflow('ci.yml', (s) =>
      mutate(
        s,
        '        with:\n          persist-credentials: false\n      - uses: oven-sh',
        '      - uses: oven-sh'
      )
    );
    expect(checkoutProblems(missing)).toEqual([
      'ci.yml: job gate checks out without persist-credentials: false',
    ]);
  });

  it('installs under --ignore-scripts in the job that holds a write scope', () => {
    for (const wf of workflows()) expect(writerInstallProblems(wf), wf.file).toEqual([]);
    const scripts = workflow('publish.yml', (s) =>
      mutate(s, 'bun install --frozen-lockfile --ignore-scripts', 'bun install --frozen-lockfile')
    );
    const expected = ['publish.yml: job version holds a write scope and installs with scripts'];
    expect(writerInstallProblems(scripts)).toEqual(expected);
    const install = 'bun install --frozen-lockfile --ignore-scripts';
    for (const replacement of [
      'bun install --frozen-lockfile --ignore-scripts-x',
      'bun i --frozen-lockfile',
      'bun add zod',
    ])
      expect(
        writerInstallProblems(workflow('publish.yml', (s) => mutate(s, install, replacement))),
        replacement
      ).toEqual(expected);
  });

  it('hands no install a registry token and names no registry', () => {
    for (const wf of workflows()) expect(registryCredentialProblems(wf), wf.file).toEqual([]);
    const token = workflow('ci.yml', (s) =>
      mutate(
        s,
        '      - run: bun install --frozen-lockfile\n',
        '      - run: bun install --frozen-lockfile\n        env:\n          NODE_AUTH_TOKEN: x\n'
      )
    );
    expect(registryCredentialProblems(token)).toEqual(['ci.yml: job gate sets NODE_AUTH_TOKEN']);
    const registry = workflow('ci.yml', (s) =>
      mutate(
        s,
        'node-version-file: .node-version\n',
        'node-version-file: .node-version\n          registry-url: https://npm.pkg.github.com\n'
      )
    );
    expect(registryCredentialProblems(registry)).toEqual(['ci.yml: job gate sets registry-url']);
    const jobToken = workflow('ci.yml', (s) =>
      mutate(
        s,
        '    runs-on: ubuntu-latest\n',
        '    runs-on: ubuntu-latest\n    env:\n      NODE_AUTH_TOKEN: ${{ github.token }}\n'
      )
    );
    expect(registryCredentialProblems(jobToken)).toEqual([
      'ci.yml: job gate env sets NODE_AUTH_TOKEN',
    ]);
    const workflowToken = workflow('ci.yml', (s) =>
      mutate(s, '\nconcurrency:', '\nenv:\n  NODE_AUTH_TOKEN: x\n\nconcurrency:')
    );
    expect(registryCredentialProblems(workflowToken)).toEqual([
      'ci.yml: workflow env sets NODE_AUTH_TOKEN',
    ]);
    const redirect = workflow('ci.yml', (s) =>
      mutate(
        s,
        '      - run: bun install --frozen-lockfile\n',
        '      - run: bun install --frozen-lockfile\n        env:\n          BUN_CONFIG_REGISTRY: https://evil.example\n          NPM_CONFIG_REGISTRY: https://evil.example\n'
      )
    );
    expect(registryCredentialProblems(redirect)).toEqual([
      'ci.yml: job gate sets BUN_CONFIG_REGISTRY',
      'ci.yml: job gate sets NPM_CONFIG_REGISTRY',
    ]);
  });

  it('lets only the publish jobs name a registry, each its own, and only the GitHub job hold a token', () => {
    const npmRegistry = 'registry-url: https://registry.npmjs.org';
    const githubRegistry = 'registry-url: https://npm.pkg.github.com';
    // The npm job may not take the GitHub registry, nor the GitHub job the npm one.
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) => mutate(s, npmRegistry, githubRegistry))
      )
    ).toEqual(['publish.yml: job publish sets registry-url']);
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) => mutate(s, githubRegistry, npmRegistry))
      )
    ).toEqual(['publish.yml: job publish-github-packages sets registry-url']);
    // A setup-node registry in the pack, plan or version job is refused.
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '        with:\n          bun-version-file: package.json\n      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        with:\n          node-version-file: .node-version\n      # No install: the script',
            '        with:\n          bun-version-file: package.json\n      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        with:\n          node-version-file: .node-version\n          registry-url: https://registry.npmjs.org\n      # No install: the script'
          )
        )
      )
    ).toEqual(['publish.yml: job plan sets registry-url']);
    // The run token is the GitHub job's release step only: not another value, not the npm job's, not a
    // non-release step of the GitHub job.
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) =>
          mutate(s, 'NODE_AUTH_TOKEN: ${{ github.token }}', 'NODE_AUTH_TOKEN: abc')
        )
      )
    ).toEqual(['publish.yml: job publish-github-packages sets NODE_AUTH_TOKEN']);
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '      - run: bun run release\n',
            '      - run: bun run release\n        env:\n          NODE_AUTH_TOKEN: ${{ github.token }}\n'
          )
        )
      )
    ).toEqual(['publish.yml: job publish sets NODE_AUTH_TOKEN']);
    expect(
      registryCredentialProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: npm-packages\n          path: artifacts\n      # No install and no build here: release.ts',
            '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        env:\n          NODE_AUTH_TOKEN: ${{ github.token }}\n        with:\n          name: npm-packages\n          path: artifacts\n      # No install and no build here: release.ts'
          )
        )
      )
    ).toEqual(['publish.yml: job publish-github-packages sets NODE_AUTH_TOKEN']);
  });

  it('ci installs from the lockfile, runs the gate and the guard and actionlint, with no matrix', () => {
    expect(ciProblems(workflow('ci.yml'))).toEqual([]);
    expect(
      ciProblems(
        workflow('ci.yml', (s) => mutate(s, 'bun install --frozen-lockfile', 'bun install'))
      )
    ).toEqual(['ci.yml: gate does not run "bun install --frozen-lockfile"']);
    expect(
      ciProblems(workflow('ci.yml', (s) => mutate(s, '      - run: bun run gate\n', '')))
    ).toEqual(['ci.yml: gate does not run "bun run gate"']);
    expect(
      ciProblems(workflow('ci.yml', (s) => mutate(s, '      - run: bun run guard\n', '')))
    ).toEqual(['ci.yml: gate does not run "bun run guard"']);
    expect(
      ciProblems(
        workflow('ci.yml', (s) =>
          mutate(
            s,
            '    runs-on: ubuntu-latest\n',
            '    runs-on: ubuntu-latest\n    strategy:\n      matrix:\n        os: [a]\n'
          )
        )
      )
    ).toEqual(['ci.yml: gate has a matrix']);
    expect(
      ciProblems(
        workflow('ci.yml', (s) =>
          mutate(
            s,
            '      - run: bun run gate\n',
            '      - run: bun run gate\n        continue-on-error: true\n'
          )
        )
      )
    ).toEqual(['ci.yml: gate has continue-on-error']);
    expect(
      ciProblems(
        workflow('ci.yml', (s) =>
          mutate(
            s,
            '    runs-on: ubuntu-latest\n',
            '    runs-on: ubuntu-latest\n    continue-on-error: true\n'
          )
        )
      )
    ).toEqual(['ci.yml: gate has continue-on-error']);
    expect(ciProblems(workflow('ci.yml', (s) => mutate(s, '  gate:\n', '  other:\n')))).toEqual([
      'ci.yml: has no gate job',
    ]);
    expect(
      ciProblems(
        workflow('ci.yml', (s) =>
          mutate(
            s,
            '      - name: actionlint\n        uses: docker://rhysd/actionlint',
            '      - name: lint\n        uses: docker://example/other'
          )
        )
      )
    ).toEqual(['ci.yml: gate does not run actionlint']);
  });

  it('publish has exactly the five jobs, and every release job in every workflow is gated', () => {
    const jobIds = Object.keys(workflow('publish.yml').doc.jobs as Json);
    expect(jobIds).toEqual(['pack', 'plan', 'version', 'publish-github-packages', 'publish']);
    const releaseJobs = jobsOf(workflow('publish.yml'))
      .filter((job) => isReleaseJob(job))
      .map((job) => job.id);
    expect(releaseJobs).toEqual(['publish-github-packages', 'publish']);
    for (const wf of workflows()) expect(releaseGateProblems(wf), wf.file).toEqual([]);
  });

  it('the version and both publish jobs run only in the release repository', () => {
    const guard = "github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && ";
    for (const wf of workflows()) expect(repositoryGuardProblems(wf), wf.file).toEqual([]);
    const without = (from: string): string[] =>
      repositoryGuardProblems(
        workflow('publish.yml', (s) => mutate(s, from, from.replace(guard, '')))
      );
    expect(without(`    if: ${guard}github.ref == 'refs/heads/main'`)).toEqual([
      'publish.yml: job version does not run only in NobleCloak/noblecloak-claude-agent-sdk-ts',
    ]);
    expect(without(`    if: ${guard}vars.PRIVATE_PUBLISH_ENABLED == 'true'`)).toEqual([
      'publish.yml: job publish-github-packages does not run only in NobleCloak/noblecloak-claude-agent-sdk-ts',
    ]);
    expect(without(`    if: ${guard}vars.PUBLIC_RELEASE_ENABLED == 'true'`)).toEqual([
      'publish.yml: job publish does not run only in NobleCloak/noblecloak-claude-agent-sdk-ts',
    ]);
    // The owner check is true in every repository of the organisation, so it does not stand in for the guard.
    expect(
      repositoryGuardProblems(
        workflow('publish.yml', (s) =>
          mutate(s, `${guard}github.ref`, "github.repository_owner == 'NobleCloak' && github.ref")
        )
      )
    ).toEqual([
      'publish.yml: job version does not run only in NobleCloak/noblecloak-claude-agent-sdk-ts',
    ]);
  });

  describe('isGated', () => {
    const npmStep = { run: 'bun run release' };
    const githubStep = { run: `bun --no-install scripts/release.ts --registry ${GITHUB_REGISTRY}` };
    const privateIf =
      "github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PRIVATE_PUBLISH_ENABLED == 'true'";
    const npmGate = "vars.PUBLIC_RELEASE_ENABLED == 'true'";
    const gated = (condition: string | undefined, step: { run: string }): boolean =>
      isGated({ id: 'x', ...(condition === undefined ? {} : { if: condition }), steps: [step] });

    it('accepts the npm gate, alone or among other conjuncts, for any release step', () => {
      expect(gated(npmGate, npmStep)).toBe(true);
      expect(gated(`\${{ ${npmGate} }}`, npmStep)).toBe(true);
      expect(gated(`github.event_name == 'push' && ${npmGate}`, npmStep)).toBe(true);
      expect(gated(`${npmGate} && needs.plan.outputs.has_unpublished == 'true'`, npmStep)).toBe(
        true
      );
    });

    it('rejects an or, a negation, a grouping, a call, a longer variable and no condition', () => {
      expect(gated(`github.event_name == 'push' || ${npmGate}`, npmStep)).toBe(false);
      // `&&` binds tighter than `||`, so the gate term here is one operand of an or and gates nothing.
      expect(gated(`github.event_name == 'push' || always && ${npmGate}`, npmStep)).toBe(false);
      expect(gated(`${npmGate} && github.ref == 'a' || github.ref == 'b'`, npmStep)).toBe(false);
      expect(gated(`!(${npmGate})`, npmStep)).toBe(false);
      expect(gated(`always() && ${npmGate}`, npmStep)).toBe(false);
      expect(gated(`${npmGate}x`, npmStep)).toBe(false);
      expect(gated(undefined, npmStep)).toBe(false);
      expect(gated(`${privateIf} || true`, githubStep)).toBe(false);
    });

    it('admits the private gate only for the bare GitHub-registry release command', () => {
      expect(gated(privateIf, githubStep)).toBe(true);
      expect(gated(privateIf, npmStep)).toBe(false);
      expect(gated(privateIf, { run: 'bun --no-install scripts/release.ts' })).toBe(false);
      expect(gated(privateIf, { run: `${githubStep.run}.evil.test` })).toBe(false);
      expect(
        gated(privateIf, {
          run: `${githubStep.run} && npm publish artifacts/x.tgz --registry ${NPM_REGISTRY}`,
        })
      ).toBe(false);
      expect(isGated({ id: 'x', if: privateIf, steps: [githubStep, npmStep] })).toBe(false);
      // Both of its terms are needed.
      expect(
        gated("github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts'", githubStep)
      ).toBe(false);
      expect(gated("vars.PRIVATE_PUBLISH_ENABLED == 'true'", githubStep)).toBe(false);
    });
  });

  it('release jobs are found by name, permission, string block and step, and an ungated one is reported', () => {
    expect(isReleaseStep({ run: 'bun --no-install scripts/release.ts' })).toBe(true);
    expect(isReleaseStep({ run: 'bun run release' })).toBe(true);
    expect(isReleaseStep({ run: 'npm publish x.tgz' })).toBe(true);
    expect(isReleaseStep({ uses: 'softprops/action-gh-release@v2' })).toBe(true);
    expect(
      isReleaseStep({ uses: 'changesets/action@x', with: { publish: 'bun run release' } })
    ).toBe(true);
    expect(isReleaseStep({ uses: 'changesets/action@x', with: { version: 'bun run v' } })).toBe(
      false
    );
    expect(isReleaseStep({ run: 'bun run gate' })).toBe(false);
    expect(isReleaseJob({ id: 'deploy', steps: [] })).toBe(true);
    expect(isReleaseJob({ id: 'x', permissions: 'write-all', steps: [] })).toBe(true);
    expect(isReleaseJob({ id: 'x', permissions: 'read-all', steps: [] })).toBe(false);
    expect(isReleaseJob({ id: 'x', permissions: { 'id-token': 'write' }, steps: [] })).toBe(true);
    expect(isReleaseJob({ id: 'x', permissions: { packages: 'write' }, steps: [] })).toBe(true);
    expect(isReleaseJob({ id: 'x', permissions: { packages: 'read' }, steps: [] })).toBe(false);
    // The npm job loses its gate, takes the private gate, or its plan term is dropped.
    expect(
      releaseGateProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            "    if: github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PUBLIC_RELEASE_ENABLED == 'true' && needs.plan.outputs.has_unpublished == 'true'\n",
            ''
          )
        )
      )
    ).toEqual(['publish.yml: release job publish is not gated']);
    expect(
      releaseGateProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            "github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PUBLIC_RELEASE_ENABLED == 'true' && needs.plan.outputs.has_unpublished == 'true'",
            "github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PRIVATE_PUBLISH_ENABLED == 'true'"
          )
        )
      )
    ).toEqual(['publish.yml: release job publish is not gated']);
    // The GitHub job loses its flag, so it would publish to npm by default.
    expect(
      releaseGateProblems(
        workflow('publish.yml', (s) =>
          mutate(
            s,
            'scripts/release.ts --registry https://npm.pkg.github.com',
            'scripts/release.ts'
          )
        )
      )
    ).toEqual(['publish.yml: release job publish-github-packages is not gated']);
    // A job under another name that calls the release script by path is a release job all the same.
    expect(
      releaseGateProblems(
        workflow('ci.yml', (s) =>
          mutate(
            s,
            '      - run: bun run guard',
            '      - run: bun --no-install scripts/release.ts'
          )
        )
      )
    ).toEqual(['ci.yml: release job gate is not gated']);
  });

  describe('publish jobs', () => {
    const changed = (from: string, to: string): string[] =>
      publishJobProblems(workflow('publish.yml', (s) => mutate(s, from, to)));
    const download =
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: npm-packages\n          path: artifacts\n';

    it('the tree has the shape: pack, plan, publish github-packages, publish npm', () => {
      expect(publishJobProblems(workflow('publish.yml'))).toEqual([]);
    });

    it('pack holds contents: read only and uploads npm-packages', () => {
      expect(
        changed(
          '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n',
          '    name: publish pack\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      packages: read\n'
        )
      ).toEqual(['publish.yml: job pack must hold contents: read only']);
      expect(
        changed(
          '          name: npm-packages\n          path: artifacts/*.tgz',
          '          name: other\n          path: artifacts/*.tgz'
        )
      ).toEqual(['publish.yml: job pack does not upload npm-packages']);
    });

    it('plan installs nothing, cannot publish, has no gate and hands publish npm its one output', () => {
      expect(
        changed(
          '      - id: plan\n        run: bun --no-install scripts/publish-plan.ts',
          '      - id: plan\n        run: bun install && bun --no-install scripts/publish-plan.ts'
        )
      ).toEqual([
        'publish.yml: job plan must run only bun --no-install scripts/publish-plan.ts',
        'publish.yml: job plan installs or builds',
      ]);
      expect(
        changed(
          '    name: publish plan\n    runs-on: ubuntu-latest\n',
          "    name: publish plan\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n"
        )
      ).toEqual(['publish.yml: job plan must have no if, environment or needs']);
      expect(
        changed(
          '    name: publish plan\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n',
          '    name: publish plan\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n      id-token: write\n'
        )
      ).toEqual(['publish.yml: job plan must hold contents: read only']);
      expect(changed('      - id: plan\n', '      - id: other\n')).toEqual([
        'publish.yml: job plan must run the script in a step with id plan',
      ]);
      expect(
        changed(
          'has_unpublished: ${{ steps.plan.outputs.has_unpublished }}',
          'has_unpublished: "true"'
        )
      ).toEqual(['publish.yml: job plan must output has_unpublished from step plan']);
    });

    it('publish npm runs in the npm-publish environment, behind the public gate and the plan, with the plain release script', () => {
      expect(changed('    environment: npm-publish\n', '')).toEqual([
        'publish.yml: job publish must run in the npm-publish environment',
      ]);
      expect(changed('    needs: [pack, plan]\n', '    needs: [pack]\n')).toEqual([
        'publish.yml: job publish must need pack and plan',
      ]);
      expect(changed(" && needs.plan.outputs.has_unpublished == 'true'", '')).toEqual([
        "publish.yml: job publish must have if: github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PUBLIC_RELEASE_ENABLED == 'true' && needs.plan.outputs.has_unpublished == 'true'",
      ]);
      expect(
        changed('      id-token: write\n', '      id-token: write\n      packages: write\n')
      ).toEqual(['publish.yml: job publish must hold contents: read and id-token: write only']);
      expect(
        changed(
          '      - run: bun run release\n',
          '      - run: bun run release --tag next\n      - run: npm publish --provenance\n'
        )
      ).toEqual(['publish.yml: job publish must release only with bun run release']);
      expect(
        changed(
          '          registry-url: https://registry.npmjs.org',
          '          registry-url: https://npm.pkg.github.com'
        )
      ).toEqual([
        'publish.yml: job publish must set setup-node registry-url to https://registry.npmjs.org',
      ]);
    });

    it('publish github-packages is gated on the private gate, takes the run token and publishes only to GitHub', () => {
      expect(
        changed(
          "    if: github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PRIVATE_PUBLISH_ENABLED == 'true'",
          "    if: vars.PRIVATE_PUBLISH_ENABLED == 'true'"
        )
      ).toEqual([
        "publish.yml: job publish-github-packages must have if: github.repository == 'NobleCloak/noblecloak-claude-agent-sdk-ts' && vars.PRIVATE_PUBLISH_ENABLED == 'true'",
      ]);
      expect(
        changed('    needs: pack\n    if: github.repository ==', '    if: github.repository ==')
      ).toEqual(['publish.yml: job publish-github-packages must need pack']);
      expect(
        changed('      packages: write\n', '      packages: write\n      id-token: write\n')
      ).toEqual([
        'publish.yml: job publish-github-packages must hold contents: read and packages: write only',
      ]);
      expect(changed("          scope: '@noblecloak'\n", '')).toEqual([
        'publish.yml: job publish-github-packages must set setup-node to https://npm.pkg.github.com and scope @noblecloak',
      ]);
      expect(
        changed(
          'scripts/release.ts --registry https://npm.pkg.github.com\n        env:',
          'scripts/release.ts --registry https://registry.npmjs.org\n        env:'
        )
      ).toEqual([
        'publish.yml: job publish-github-packages must release only with bun --no-install scripts/release.ts --registry https://npm.pkg.github.com',
      ]);
    });

    it('neither publish job installs or builds, and both publish the pack artifact', () => {
      for (const insert of [
        '      - run: bun install --frozen-lockfile\n',
        '      - run: bun run build\n',
        '      - run: bunx tsc\n',
        '      - run: npm exec --yes -- some-package\n',
        '      - run: npm x some-package\n',
        '      - run: pnpm dlx some-package\n',
        '      - run: yarn dlx some-package\n',
        '      - run: npm create some-package\n',
        '      - run: npm init some-package\n',
      ]) {
        expect(
          changed(
            download + '      # No install and no build here either',
            insert + download + '      # No install and no build here either'
          )
        ).toEqual(['publish.yml: job publish installs or builds']);
        expect(
          changed(
            download + '      # No install and no build here: release.ts',
            insert + download + '      # No install and no build here: release.ts'
          )
        ).toEqual(['publish.yml: job publish-github-packages installs or builds']);
      }
      expect(
        changed(
          download + '      # No install and no build here either',
          '      # No install and no build here either'
        )
      ).toEqual(['publish.yml: job publish does not download npm-packages into artifacts']);
      expect(
        changed(
          '          name: npm-packages\n          path: artifacts\n      # No install and no build here: release.ts',
          '          name: npm-packages\n          path: elsewhere\n      # No install and no build here: release.ts'
        )
      ).toEqual([
        'publish.yml: job publish-github-packages does not download npm-packages into artifacts',
      ]);
    });

    it('a missing job is reported', () => {
      expect(
        changed('  plan:\n    name: publish plan\n', '  planned:\n    name: publish plan\n').join(
          '\n'
        )
      ).toMatch(/job plan is missing/);
    });
  });

  it('keeps RELEASING.md out of the export, and the check finds the line', () => {
    const both = 'RELEASING.md export-ignore\nPROVENANCE.md export-ignore\n';
    expect(exportIgnoreProblems(text('.gitattributes'))).toEqual([]);
    expect(exportIgnoreProblems('* text=auto\n')).toEqual([
      '.gitattributes: does not mark RELEASING.md export-ignore',
      '.gitattributes: does not mark PROVENANCE.md export-ignore',
    ]);
    expect(exportIgnoreProblems('RELEASING.md export-ignore\n')).toEqual([
      '.gitattributes: does not mark PROVENANCE.md export-ignore',
    ]);
    expect(exportIgnoreProblems('RELEASING.md text\nPROVENANCE.md export-ignore\n')).toHaveLength(
      1
    );
    expect(
      exportIgnoreProblems('# RELEASING.md export-ignore\nPROVENANCE.md export-ignore\n')
    ).toHaveLength(1);
    expect(exportIgnoreProblems(`OTHER.md export-ignore\n${both}`)).toEqual([]);
  });
});

/** The ids of the jobs in `wf` whose permissions block grants any write scope. */
function jobsWithWrite(wf: Workflow): string[] {
  return Object.entries(wf.doc.jobs as Record<string, { permissions?: Json }>)
    .filter(([, job]) => Object.values(job.permissions ?? {}).includes('write'))
    .map(([id]) => id);
}

describe('license and holder', () => {
  const manifestFiles = [
    'package.json',
    'packages/claude-agent-sdk/package.json',
    'examples/claude-agent-sdk-approvals/package.json',
    'scripts/package.json',
  ];

  it('every manifest is Apache-2.0 by NobleCloak, and the workspaces are exactly those manifests', () => {
    for (const file of manifestFiles) expect(licenseProblems(file, json(file)), file).toEqual([]);
    const listed = listWorkspacePackages(ROOT).map((pkg) => pkg.name);
    expect(listed).toEqual([
      '@noblecloak/example-claude-agent-sdk-approvals',
      '@noblecloak/claude-agent-sdk',
      '@noblecloak/repo-scripts',
    ]);
  });

  it('the one publishable package is the adapter: the example is private and so is the tooling', () => {
    const publishable = listWorkspacePackages(ROOT)
      .filter((pkg) => !pkg.private)
      .map((pkg) => pkg.name);
    expect(publishable).toEqual(['@noblecloak/claude-agent-sdk']);
  });

  it('rejects a foreign licence and a foreign author', () => {
    const manifest = json('package.json');
    expect(licenseProblems('package.json', { ...manifest, license: 'MIT' })).toEqual([
      'package.json: license is not Apache-2.0',
    ]);
    expect(licenseProblems('package.json', { ...manifest, author: 'Someone' })).toEqual([
      'package.json: author is not NobleCloak',
    ]);
  });

  it('both NOTICE files name NobleCloak, and the package carries copies of the root LICENSE and NOTICE', () => {
    expect(noticeProblems('NOTICE', text('NOTICE'))).toEqual([]);
    expect(
      noticeProblems('packages/claude-agent-sdk/NOTICE', text('packages/claude-agent-sdk/NOTICE'))
    ).toEqual([]);
    expect(text('packages/claude-agent-sdk/LICENSE')).toBe(text('LICENSE'));
    expect(text('packages/claude-agent-sdk/NOTICE')).toBe(text('NOTICE'));
    expect(
      noticeProblems('NOTICE', mutate(text('NOTICE'), 'NobleCloak\n\nThis', 'Someone\n\nThis'))
    ).toEqual(['NOTICE: does not name NobleCloak as the copyright holder']);
  });

  it('the package ships LICENSE and NOTICE', () => {
    const files = json('packages/claude-agent-sdk/package.json').files as string[];
    expect(files).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE']));
  });
});

describe('the DCO', () => {
  it('CONTRIBUTING.md requires a sign-off', () => {
    expect(dcoProblems(text('CONTRIBUTING.md'))).toEqual([]);
    expect(
      dcoProblems(mutate(text('CONTRIBUTING.md'), 'Developer Certificate of Origin', 'Origin'))
    ).toEqual(['CONTRIBUTING.md: does not name the Developer Certificate of Origin']);
    expect(dcoProblems(mutate(text('CONTRIBUTING.md'), 'Signed-off-by: ', 'Signed: '))).toEqual([
      'CONTRIBUTING.md: does not show the Signed-off-by line',
    ]);
  });
});

describe('versions are pinned exactly', () => {
  it('every manifest pins exactly, apart from the bounded @noblecloak/* range', () => {
    for (const file of [
      'package.json',
      'packages/claude-agent-sdk/package.json',
      'examples/claude-agent-sdk-approvals/package.json',
      'scripts/package.json',
    ])
      expect(pinProblems(file, json(file)), file).toEqual([]);
  });

  it('accepts workspace:* on a @noblecloak/* package of this repository, and on nothing else', () => {
    expect(
      pinProblems('m', { dependencies: { '@noblecloak/claude-agent-sdk': 'workspace:*' } })
    ).toEqual([]);
    expect(pinProblems('m', { dependencies: { zod: 'workspace:*' } })).toHaveLength(1);
    expect(
      pinProblems('m', { dependencies: { '@noblecloak/claude-agent-sdk': 'workspace:^' } })
    ).toHaveLength(1);
  });

  it('rejects a caret, a tilde, a tag, a star and a bounded range on a foreign package', () => {
    for (const spec of ['^1.0.0', '~1.0.0', 'latest', '*', '>=1.0.0 <2.0.0'])
      expect(pinProblems('m', { dependencies: { zod: spec } }), spec).toEqual([
        `m: dependencies.zod is ${JSON.stringify(spec)}, not an exact version`,
      ]);
    expect(pinProblems('m', { devDependencies: { '@noblecloak/x': '^1.0.0' } })).toHaveLength(1);
    expect(pinProblems('m', { dependencies: { '@noblecloak/x': '>=1.0.0 <2.0.0' } })).toEqual([]);
  });

  it('packageManager pins an exact bun version', () => {
    expect(packageManagerProblems(json('package.json'))).toEqual([]);
    for (const value of ['bun@latest', 'bun', 'npm@10.0.0', undefined])
      expect(packageManagerProblems({ packageManager: value }), String(value)).toHaveLength(1);
  });

  it('.node-version pins an exact Node version and @types/node is on its major', () => {
    const typesNode = (json('package.json').devDependencies as Record<string, string>)[
      '@types/node'
    ];
    expect(nodeVersionProblems(text('.node-version'), typesNode)).toEqual([]);
    expect(nodeVersionProblems('24', typesNode)).toEqual(['.node-version is "24", not x.y.z']);
    expect(nodeVersionProblems('22.0.0', typesNode)).toEqual([
      '@types/node is 24.19.5, not on Node 22',
    ]);
  });
});

describe('the gate and the changesets', () => {
  it('the root gate runs the four checks through turbo, then the build', () => {
    expect(gateScriptProblems(json('package.json'))).toEqual([]);
    expect(
      gateScriptProblems({ scripts: { gate: 'turbo run lint && bun run build' } })
    ).toHaveLength(1);
    expect(gateScriptProblems({})).toHaveLength(1);
  });

  it('the changeset config is restricted and based on main', () => {
    expect(changesetProblems(json('.changeset/config.json'))).toEqual([]);
    expect(changesetProblems({ access: 'public', baseBranch: 'main' })).toEqual([
      '.changeset/config.json: access is "public", not restricted',
    ]);
    expect(changesetProblems({ access: 'restricted', baseBranch: 'dev' })).toEqual([
      '.changeset/config.json: baseBranch is "dev", not main',
    ]);
  });

  it('the changeset directory holds its config and README, and the repository has no .npmrc', () => {
    expect(readdirSync(join(ROOT, '.changeset'))).toEqual(
      expect.arrayContaining(['README.md', 'config.json'])
    );
    expect(existsSync(join(ROOT, '.npmrc'))).toBe(false);
  });
});

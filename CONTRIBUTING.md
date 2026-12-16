# Contributing to NobleCloak Claude Agent SDK adapter (TypeScript)

## Developer Certificate of Origin

Every commit must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/):

```
Signed-off-by: Your Name <you@example.com>
```

`git commit -s` adds the line. There is no CLA.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat(claude-agent-sdk): …`, `fix(scripts): …`,
`chore: …`, `docs: …`.

## Changesets

A change to `packages/claude-agent-sdk`, the one publishable package, needs a changeset. Run
`bun run changeset`, select the package and the bump, and commit the generated `.changeset/*.md` with your
change. The tooling workspace (`scripts/`) is private and not versioned. `.changeset/config.json` says
`access: restricted` as a placeholder; the package's `publishConfig.access` (`public`) decides the access a
publish uses.

## Local gate

Run these before you open a pull request:

```sh
bun install --frozen-lockfile   # needs no token; see "The contract packages"
bun run gate      # turbo run format:check lint typecheck test, then build
bun run guard     # no path or git dependencies, no registry mapping, no token, Apache-2.0 everywhere
```

`bun install` also points git at `.githooks/` (the root `prepare` script sets `core.hooksPath`), whose
`pre-commit` hook runs `bun run guard`, so a private dependency is caught before it is committed.

Always use `bun run test`, never `bun test`: every package runs vitest with coverage, and each package fails
below 80% lines, functions, branches or statements.

## The contract packages

The adapter is built against `@noblecloak/client` and `@noblecloak/spec` (the mock and the conformance
suite). Both install by exact version from the public npm registry (registry.npmjs.org), like every other
dependency. The repository has no `.npmrc` and maps no scope to another registry, so installing needs no token,
locally or in CI, and `bun.lock` records the packages with no URL.

`contract.json` records the pair (`"phase": "registry"`, the two versions, and the contract revision they
carry as the label `contractRevision`). The adapter names the spec at exactly that version (a devDependency);
the root manifest names neither package and nothing has `overrides`. `scripts/contract.test.ts` fails when
`contract.json`, those manifests and the installed versions disagree, when a manifest has an `overrides` or
`resolutions` block or a `file:`/`link:` dependency, or when a `vendor/` directory exists.

The adapter's `dependencies` is the one place that names a range. `contract.json` records it beside the
client's version as `"range": ">=<floor> <<ceiling>"`, and `packages/claude-agent-sdk/package.json` names the
client as exactly that string, so an application whose own `@noblecloak/client` is inside the range installs one
copy of it. The recorded version is the one installed and tested here and must lie inside the range. The range
is bounded on purpose:

- The ceiling is the next minor after the tested version. A client minor has carried a breaking change before
  1.0, so a new minor is admitted only by moving the pair to it, running the gate and releasing the adapter.
  A client patch needs no adapter release.
- The floor is the oldest client the adapter's source works with. CI does not run the tests at the floor:
  raise it in the same pull request as the first use of a newer client API.

To move to a new pair: change the two versions (and the revision label) in `contract.json`, raise the range's
ceiling to the minor after the new client version (and its floor if the adapter now needs more), change the
same versions and the range in the manifest that names them, and run `bun install` to rewrite `bun.lock`.

## Packing

`bun run pack:all` packs every public workspace package into `artifacts/` and checks each tarball carries
`LICENSE`, `NOTICE` and `README.md`. `publish.yml` runs it in its `pack` job and uploads the tarballs; the publish
jobs below publish those tarballs with `scripts/release.ts`.

## CI and publishing

`.github/workflows/ci.yml` runs on every pull request and every push to `main`, on one runner with no matrix:
`gate` (`bun install --frozen-lockfile`, `bun run gate`, `bun run guard`, actionlint). It holds `contents: read`
and nothing else, and is handed no token: the install reads public npm.

`.github/workflows/publish.yml` runs on every `main` push and every `v*` tag. `publish pack` builds and packs the
tarballs as the `npm-packages` artifact and holds `contents: read` only. `publish version` holds write scopes, so
it installs with `--ignore-scripts` and no dependency lifecycle script runs in it. It opens or updates the
Changesets version pull request and publishes nothing; it is opened with `github.token`, so no `pull_request`
workflow runs on it until a maintainer closes and reopens it. Every job that holds a write scope checks out with
`persist-credentials: false`, so `github.token` is not left in `.git/config` while dependencies install; the
`changesets/action` step is handed the token explicitly.

Two publish jobs and a plan job follow. Each publish job is behind its own repository variable and off until that
variable is set. Neither publish job runs `bun install` or a build: each downloads the `npm-packages` artifact and
runs `scripts/release.ts` (Node built-ins only, with `bun --no-install`), which publishes only versions the registry
lacks.

- `publish plan` holds `contents: read`, installs nothing and publishes nothing. It runs `scripts/publish-plan.ts`,
  which asks npm whether the package is missing at its current version and outputs `has_unpublished`.
- `publish npm` runs when `PUBLIC_RELEASE_ENABLED` is `true` and the plan answered yes, in the `npm-publish`
  environment, so it waits for that environment's reviewers. It publishes to npmjs by OIDC trusted publishing: it holds
  `id-token: write` and reads no npm token. A package npm has not seen is skipped with a warning, because its first
  publish is manual, by a maintainer. `bun run release:check` is the check a
  maintainer runs before that first publish.
- `publish github-packages` runs when `PRIVATE_PUBLISH_ENABLED` is `true`. It
  holds `packages: write`, authenticates with the run's `github.token`, and publishes only
  `@noblecloak/claude-agent-sdk` to the organisation's GitHub Packages registry.

No workflow reads the `secrets` context. The `version` job is the only job in any workflow with `contents` or
`pull-requests` write. The `publish npm` job alone holds `id-token`, and the `publish github-packages` job alone holds
`packages`. Every workflow's top-level `permissions` is exactly `contents: read`, and no job uses a string block such
as `write-all`. `scripts/repo-policy.test.ts` asserts these properties, that every release job is gated and neither
publish job installs, builds or downloads and runs a package (`npx`, `bunx`, `npm exec`, `pnpm dlx`, `yarn dlx` and
the like), and that every action is pinned to a full commit SHA with a version comment.

`publish version`, `publish npm` and `publish github-packages` run only in `NobleCloak/noblecloak-claude-agent-sdk-ts`
(`github.repository` is checked in each job's condition); in any other repository, a fork included, they are skipped.
`publish github-packages` is therefore dormant in every documented configuration (the release repository leaves
`PRIVATE_PUBLISH_ENABLED` unset); the job stays in place for a maintainer who decides to use it.

## Rules the tree enforces

- No dependency from a URL, a git or `github:` source, or a `file:`/`link:` path, and no registry other than
  `registry.npmjs.org` in `.npmrc`, `bunfig.toml`, `bun.lock` or `publishConfig`. No scope is mapped to a
  registry, and no `.npmrc` or `bunfig.toml` holds an auth line (a token, a password or a username).
  `bun run guard` checks it.
- Every `package.json` declares `"license": "Apache-2.0"` and `"author": "NobleCloak"`.
- No `any`. Type-only imports use `import type`. Relative imports end in `.js`.
- Dependencies are pinned to exact versions, except the adapter's bounded range on `@noblecloak/client` (see
  "The contract packages"). Dependabot opens grouped pull requests, minor and patch together and majors
  together, monthly and at most three at a time (`.github/dependabot.yml`); a security fix or a superseding
  pull request may bump by hand, regenerating `bun.lock` with `bun install`. Dependabot does not move the bun
  version (`packageManager`) or the Node version (`.node-version`); bump those by hand.

## Toolchain pins

Two majors are held back from their latest release. Each entry names what holds it back and when to lift it.

- **`typescript` 6.x**, at its latest release. `typescript-eslint` (and its
  `@typescript-eslint/typescript-estree`) declare a `typescript` peer range that stops short of 7, so the
  linter does not support TypeScript 7. The whole repository uses one TypeScript version; 6 and 7 are never
  mixed. **Lift when** a `typescript-eslint` release widens that range: move `typescript` to 7.x and delete
  the `typescript` entry from `ignore:` in `.github/dependabot.yml`.
- **`@types/node` 24.x** tracks the Node line in `.node-version` (24), so the types describe the runtime the
  repository uses. A newer major describes APIs the pinned Node does not have. **Lift when**
  `.node-version` moves to a new LTS line: bump both in the same pull request and delete the `@types/node`
  entry from `ignore:` in `.github/dependabot.yml`.

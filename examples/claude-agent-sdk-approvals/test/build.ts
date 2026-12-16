/**
 * Builds what the end-to-end tests start as processes: the adapter (the example resolves
 * `@noblecloak/claude-agent-sdk` to its `dist`, so a change to the adapter only shows once it is rebuilt) and the
 * example's own entry points.
 *
 * Under turbo (`bun run test` or `bun run gate` at the root) the adapter is not rebuilt here: turbo has already
 * built it (`test` depends on `^build`), and its build cleans `dist` first, so a rebuild here would empty the
 * adapter's `dist` while turbo runs the example's `lint` and `typecheck` in parallel, which then cannot resolve the
 * adapter's types. Turbo sets `TURBO_HASH` in the environment of every task it runs. Run from the example's own
 * directory (`bun run test` there), the adapter is rebuilt, so an edit to it takes effect.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { build } from 'tsup';

const ADAPTER_DIR = join(import.meta.dirname, '../../../packages/claude-agent-sdk');

/** Whether the adapter must be rebuilt here: only when turbo has not built it for this run. */
export const rebuildsAdapter = (env: NodeJS.ProcessEnv): boolean => env.TURBO_HASH === undefined;

export default async function setup(): Promise<void> {
  if (rebuildsAdapter(process.env)) {
    execFileSync('bun', ['run', 'build'], { cwd: ADAPTER_DIR, stdio: 'pipe' });
  }
  await build({ config: 'tsup.config.ts', silent: true });
}

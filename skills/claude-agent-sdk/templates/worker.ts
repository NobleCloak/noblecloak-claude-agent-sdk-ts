/**
 * The resumer worker: its own process, the same service principal as the agent and the same Claude Code
 * configuration directory and working directory (the SDK finds the session to resume by them). It watches for
 * approvals the agent opened and, once a person approves one, resumes the session with a prompt that asks the
 * model to make the call again. Run it for as long as the agent runs (`node --import tsx src/noblecloak/worker.ts`,
 * or the build of it). The file has no top-level `await`, so it runs the same in a package with or without
 * `"type": "module"`.
 *
 * `makeOptions` must build the options the agent's session had, the same way: the resumed session is gated by the
 * options this returns. Write `governed-options.ts` (the SKILL's step) so that the agent and this worker both call it.
 */
import { GovernanceError, runResumer } from '@noblecloak/claude-agent-sdk';

import { agentGovernance } from './governance.js';
import { buildGovernedOptions } from './governed-options.js';
import { say } from './log.js';

/** Say why the worker stops and exit non-zero, so a supervisor restarts it. */
function fatal(error: unknown): never {
  say('worker_fatal', {
    code: error instanceof GovernanceError ? error.code : undefined,
    message: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
}

async function main(): Promise<void> {
  const governance = await agentGovernance();
  const expectedPrincipal = process.env.NC_EXPECTED_PRINCIPAL;
  const worker = await runResumer({
    governance,
    makeOptions: () => buildGovernedOptions(governance),
    ...(expectedPrincipal === undefined || expectedPrincipal === '' ? {} : { expectedPrincipal }),
    onReady: ({ principal }) => {
      say('worker_ready', { principal });
    },
    onResumed: (approvalId, outcome) => {
      say('worker_resumed', { approval_id: approvalId, ...outcome });
    },
    onError: (error, approvalId) => {
      say('worker_error', { code: error.code, message: error.message, approval_id: approvalId });
    },
    // The worker stops itself when an approval it lists as its own cannot be read back (`not_owner`: the
    // Resumption answered 403).
    onFatal: fatal,
  });
  process.once('SIGTERM', () => {
    void worker.stop().then(() => process.exit(0));
  });
}

// A failure while starting (a missing variable, `principal_mismatch`, a rejected token) ends here.
main().catch(fatal);

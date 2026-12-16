/**
 * The resumer worker: its own process, the same service principal as the agent (only the principal that created
 * an approval reads its continuation), the same options builder, and the same Claude Code configuration directory,
 * so the session the agent started is found. It resumes the session of each approval that is approved, with a
 * prompt that asks the model to make the call again.
 *
 * With `NC_RESUME_APPROVAL=<approval id>` it handles that one approval instead: it waits until the approval
 * leaves `pending`, then resumes it (approved) or says that it is closed (rejected, expired, withdrawn).
 */
import { runResumer, waitAndResume } from '@noblecloak/claude-agent-sdk';

import { env, say } from '../log.js';
import { buildOptions, configFromEnv, governanceFromEnv } from '../session.js';

const governance = governanceFromEnv();
const config = configFromEnv();
const makeOptions = (): ReturnType<typeof buildOptions> => buildOptions(governance, config);

const single = process.env.NC_RESUME_APPROVAL;
if (single !== undefined && single !== '') {
  const outcome = await waitAndResume(single, { governance, makeOptions });
  say('worker_outcome', { approval_id: single, ...outcome });
  process.exit(0);
}

const worker = await runResumer({
  governance,
  makeOptions,
  expectedPrincipal: env('NC_EXPECTED_PRINCIPAL'),
  onReady: ({ principal }) => {
    say('worker_ready', { principal });
  },
  onResumed: (approvalId, outcome) => {
    say('worker_resumed', { approval_id: approvalId, ...outcome });
  },
  onError: (error, approvalId) => {
    say('worker_error', { code: error.code, message: error.message, approval_id: approvalId });
  },
  onFatal: (error) => {
    say('worker_fatal', { code: error.code, message: error.message });
    process.exit(1);
  },
});
process.once('SIGTERM', () => {
  void worker.stop().then(() => process.exit(0));
});

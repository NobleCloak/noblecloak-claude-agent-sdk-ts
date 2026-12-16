/**
 * The approver: the person in the inbox, as a script. Waits for a pending approval and approves it (or, with
 * `--deny`, rejects it). Approval ids on the command line limit it to those approvals.
 */
import { approvePending, denyPending } from '../deployment.js';
import { env, say } from '../log.js';

const args = process.argv.slice(2);
const deny = args.includes('--deny');
const only = args.filter((arg) => !arg.startsWith('--'));
const deployment = { baseUrl: env('NC_BASE_URL') };
const token = env('NC_APPROVER_TOKEN');
const deadline = Date.now() + 60_000;
for (;;) {
  const answered = deny
    ? await denyPending(deployment, token, only.length === 0 ? undefined : only)
    : await approvePending(deployment, token, only.length === 0 ? undefined : only);
  if (answered.length > 0) {
    say(deny ? 'denied' : 'approved', { approval_ids: answered });
    break;
  }
  if (Date.now() > deadline) throw new Error('no approval became pending');
  await new Promise((resolve) => setTimeout(resolve, 200));
}

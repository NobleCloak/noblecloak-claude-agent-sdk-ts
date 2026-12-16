/**
 * The model's retry of a call that was denied for approval. In retry mode the retried call carries a new
 * `tool_use_id`, so its continuation differs from the one stored on the open approval and `/v1/decisions` answers
 * 409 `continuation_conflict`; from contract rev 20 that 409 names the open approval (`approval_id`) where the
 * deployment lists the feature `continuations.conflict_approval_id`. This module acts on that name: it reads the
 * approval and, by its state, denies the call as still pending or redeems it (`redeemApproval` with the retry
 * match). A 409 that names nothing never gets here.
 */
import { isTransient } from '@noblecloak/client/governance-api';

import { deny, failureDenial, untilAborted } from './denial.js';
import type { Governance } from './governance.js';
import { approvalHandle } from './handle.js';
import { redeemApproval } from './redeem.js';
import type { RedeemCall, RedeemOutcome } from './redeem.js';

/** The retried call, and the approval the 409 named. `call.match` is ignored: a retry is always the retry match. */
export type RetriedCall = Omit<RedeemCall, 'match'>;

/**
 * What `settleRetry` answers: the denial to return, or `ok` with the policy the approval names (`undefined` when
 * the approval names none: no policy matched explicitly and the default applied), for the audit record.
 */
export type RetryOutcome =
  | {
      readonly ok: true;
      readonly policy: { readonly id: string; readonly version: number } | undefined;
    }
  | Extract<RedeemOutcome, { ok: false }>;

/**
 * Settles a retried call whose decide answered 409 `continuation_conflict` naming `call.approvalId`:
 * `pending` (an `escalated` approval is still `pending`): denied `approval_pending` with the handle, nothing
 * consumed; `approved`: redeemed, and the call may run only if `/consume` answered (the outcome then carries the
 * policy the approval names); `rejected`, `expired`, `withdrawn` or `consumed`: denied with the code `pauseCall`
 * gives that state (`approval_rejected`, ...), and `api_error` for an unknown state; a read the deployment
 * refuses (a non-transient 4xx): `continuation_conflict`; a transient read: `unreachable`; an abort: `aborted`.
 * Never throws for a `/v1` failure.
 */
export async function settleRetry(
  governance: Governance,
  call: RetriedCall,
  said: string,
  signal: AbortSignal
): Promise<RetryOutcome> {
  const handle = approvalHandle(call.approvalId);
  let policy: { readonly id: string; readonly version: number } | undefined;
  try {
    const read = await untilAborted(governance.api.getApproval(call.approvalId), signal);
    if (read === 'aborted') {
      return {
        ok: false,
        output: deny('aborted', `The approval was not read before the hook was aborted. ${handle}`),
      };
    }
    if (!read.ok) {
      if (isTransient(read)) {
        return {
          ok: false,
          output: deny(
            'unreachable',
            `GET the approval answered ${String(read.problem.status)}. ${handle}`
          ),
        };
      }
      return { ok: false, output: deny('continuation_conflict', `${said} ${handle}`) };
    }
    // A 200 whose body is not an approval object (`data: null`) or names `policy: null` is the deployment's
    // fault, not an unreachable one.
    const body: unknown = read.data;
    if (
      typeof body !== 'object' ||
      body === null ||
      (body as { policy?: unknown }).policy === null
    ) {
      return {
        ok: false,
        output: deny('api_error', `GET the approval answered a malformed approval. ${handle}`),
      };
    }
    const state: unknown = read.data.state;
    if (state === 'pending') {
      return {
        ok: false,
        output: deny(
          'approval_pending',
          `The call is still awaiting approval: the approval ${call.approvalId} is pending. ${handle}`
        ),
      };
    }
    if (state !== 'approved') {
      // The mapping `pauseCall` gives an approval in that state.
      const text = (what: string): string =>
        `${call.toolRef} needs approval, and it was ${what}. ${handle}`;
      switch (state) {
        case 'rejected':
          return { ok: false, output: deny('approval_rejected', text('rejected')) };
        case 'expired':
          return { ok: false, output: deny('approval_expired', text('expired')) };
        case 'withdrawn':
          return { ok: false, output: deny('approval_withdrawn', text('withdrawn')) };
        case 'consumed':
          return { ok: false, output: deny('approval_consumed', text('consumed')) };
        default:
          return {
            ok: false,
            output: deny(
              'api_error',
              `GET the approval answered an unknown approval state. ${handle}`
            ),
          };
      }
    }
    const named = read.data.policy;
    policy = named === undefined ? undefined : { id: named.id, version: named.version };
  } catch (error) {
    return { ok: false, output: failureDenial(error, 'GET the approval', handle) };
  }
  const redeemed = await redeemApproval(governance, { ...call, match: 'retry' }, signal);
  return redeemed.ok ? { ok: true, policy } : redeemed;
}

/**
 * The approval a call that needs one opens, and what the adapter does with it: the continuation every decide
 * request carries, the denial that hands the caller the approval id, the withdraw of an open approval, and the
 * opt-in wait inside the hook.
 *
 * v1 pauses in retry mode only: a `step_up` answer from `/v1/decisions` is the opened approval, the hook denies
 * the call carrying the approval id, and the adapter never answers `defer`. Redeeming an approved approval is
 * `redeem.ts`.
 */
import { isTransient } from '@noblecloak/client/governance-api';
import type { ApprovalHandle, ContinuationBody } from '@noblecloak/client/governance-api';
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { deny, failureDenial, untilAborted } from './denial.js';
import type { DenialCode } from './denial.js';
import { GovernanceError } from './errors.js';
import type { Governance } from './governance.js';
import { approvalHandle, isCarriableApprovalId } from './handle.js';
import { redeemApproval } from './redeem.js';

/** The continuation kind of this adapter, as the contract names it. */
const CONTINUATION_KIND = 'claude_agent_sdk';

/**
 * The continuation every `/v1/decisions` request carries (v1 ruling, item 1): pull delivery, and the
 * correlation `{ session_id, tool_use_id, agent_id?, mode: 'retry' }`. `agent_id` is left out for the main
 * agent, as the contract says. The deployment stores it only when the decision is `step_up`, and ignores it on
 * `allow` and `deny`.
 */
export function continuationOf(call: {
  readonly sessionId: string;
  readonly toolUseId: string;
  readonly agentId?: string | undefined;
}): ContinuationBody {
  return {
    kind: CONTINUATION_KIND,
    delivery: 'pull',
    correlation: {
      session_id: call.sessionId,
      tool_use_id: call.toolUseId,
      ...(call.agentId === undefined ? {} : { agent_id: call.agentId }),
      mode: 'retry',
    },
  };
}

/** What `withdrawApproval` found. */
export type WithdrawOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * `unreachable`: `/v1` could not be reached or answered 5xx, 408 or 429, so the approval may still be
       * open. `refused`: the deployment answered with a 4xx (an approval that is not open, not this
       * principal's, or unknown), see `status` and `code`.
       */
      readonly reason: 'unreachable' | 'refused';
      readonly status?: number;
      readonly code?: string;
    };

/**
 * Withdraws the open approval `approvalId` (`POST /v1/approvals/{id}/withdraw`: requester-only, and it frees
 * the identity, so the next identical call opens a new approval). It never throws for a `/v1` failure: the
 * outcome says whether the approval is withdrawn. A principal check that fails (`expectedPrincipal`) is the
 * one failure that propagates, as the `GovernanceError` it is.
 */
export async function withdrawApproval(
  governance: Governance,
  approvalId: string
): Promise<WithdrawOutcome> {
  try {
    const answered = await governance.api.withdraw(approvalId);
    if (answered.ok) return { ok: true };
    if (isTransient(answered)) return { ok: false, reason: 'unreachable' };
    return {
      ok: false,
      reason: 'refused',
      status: answered.problem.status,
      code: answered.problem.code,
    };
  } catch (error) {
    if (
      error instanceof GovernanceError &&
      (error.code === 'principal_mismatch' || error.code === 'principal_unavailable')
    ) {
      throw error;
    }
    return { ok: false, reason: 'unreachable' };
  }
}

/** The call a `step_up` answer paused: what the hook decided, and the approval the deployment opened for it. */
export interface PausedCall {
  readonly toolRef: string;
  /** `argDigest` of `arguments`. */
  readonly digest: string;
  readonly arguments: Record<string, unknown>;
  readonly sessionId: string;
  readonly toolUseId: string;
  readonly agentId?: string | undefined;
  /** The approval handle of the `step_up` answer, as the deployment sent it. */
  readonly approval: ApprovalHandle | undefined;
}

/** The inline wait: how long, at most, the hook blocks on a pending approval. Unset: it does not wait. */
export interface PauseConfig {
  readonly waitInline?: { readonly maxMs: number } | undefined;
  /**
   * The time (epoch ms) by which the wait must end, so the redemption that follows still fits in the hook's
   * timeout; the wait lasts `maxMs` or until then, whichever is shorter. Unset: `maxMs` alone.
   */
  readonly waitUntil?: number | undefined;
}

/**
 * The part of the hook's timeout the inline wait leaves for what follows it: the decide request has used its
 * share before the wait starts, and redeeming (Resumption, key set, `/consume`) comes after. A tenth of the
 * timeout, at most 10 s: the default 60 s hook timeout allows a wait of up to 54 s.
 */
export const redeemMarginMs = (hookTimeoutMs: number): number =>
  Math.min(10_000, Math.floor(hookTimeoutMs / 10));

export type PauseOutcome =
  /** The approval `approvalId` was approved inside the wait and consumed: the call may run. */
  | { readonly allow: true; readonly approvalId: string }
  /** The call must not run: the denial to return. */
  | { readonly allow: false; readonly output: HookJSONOutput };

/** A denial that carries the approval id, so the caller and the resume worker can find the approval. */
const denyWithHandle = (code: DenialCode, id: string, text: string): PauseOutcome => ({
  allow: false,
  output: deny(code, `${text} ${approvalHandle(id)}`),
});

/** Resolves after `ms`, or as soon as `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/** The longest `GET /v1/approvals/{id}/wait` holds, in seconds (the contract's maximum). */
const MAX_POLL_SECONDS = 55;
/** A long poll that answers `pending` sooner than this is not holding: the next one waits before it asks. */
export const EARLY_ANSWER_MS = 100;
/** How long to wait before asking again after such an answer. */
export const EARLY_ANSWER_PAUSE_MS = 250;

type Waited = { readonly state: string } | { readonly output: HookJSONOutput };

/**
 * Waits on the pending approval `id` for at most `maxMs`, in long polls, and answers its state: `pending` when
 * the time ran out. The hook's own abort and a failed poll end it with a denial that carries the handle; the
 * approval stays open either way.
 */
async function waitForResolution(
  governance: Governance,
  id: string,
  maxMs: number,
  signal: AbortSignal
): Promise<Waited> {
  const handle = approvalHandle(id);
  const stop = new AbortController();
  // `stop` is aborted by the deadline or by the hook's own abort; the hook's signal tells the two apart.
  const timer = setTimeout(() => {
    stop.abort();
  }, maxMs);
  const onAbort = (): void => {
    stop.abort();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const deadline = Date.now() + maxMs;
  const cutBy = (): 'hook' | 'deadline' | undefined =>
    signal.aborted ? 'hook' : stop.signal.aborted ? 'deadline' : undefined;
  const abortedDenial = (): Waited => ({
    output: deny('aborted', `The wait for the approval was aborted. ${handle}`),
  });
  try {
    for (;;) {
      if (cutBy() === 'hook') return abortedDenial();
      const remaining = deadline - Date.now();
      if (cutBy() === 'deadline' || remaining <= 0) return { state: 'pending' };
      const seconds = Math.min(MAX_POLL_SECONDS, Math.max(1, Math.ceil(remaining / 1000)));
      const started = Date.now();
      try {
        // The signal also cancels the request where `fetch` honours it; the race covers a fetch that does not.
        const answered = await untilAborted(
          governance.api.waitApproval(id, seconds, stop.signal),
          stop.signal
        );
        if (answered === 'aborted') {
          return cutBy() === 'hook' ? abortedDenial() : { state: 'pending' };
        }
        if (!answered.ok) {
          const said = `GET /v1/approvals/{id}/wait answered ${String(answered.problem.status)} ${answered.problem.code}.`;
          return {
            output: deny(isTransient(answered) ? 'unreachable' : 'api_error', `${said} ${handle}`),
          };
        }
        if (answered.data.state !== 'pending') return { state: answered.data.state };
      } catch (error) {
        // The wait is cut by the hook's abort or by its own deadline; anything else is a failed poll.
        const cut = cutBy();
        if (cut === 'hook') return abortedDenial();
        if (cut === 'deadline') return { state: 'pending' };
        return { output: failureDenial(error, 'GET /v1/approvals/{id}/wait', handle) };
      }
      if (Date.now() - started < EARLY_ANSWER_MS) {
        await sleep(
          Math.min(EARLY_ANSWER_PAUSE_MS, Math.max(0, deadline - Date.now())),
          stop.signal
        );
      }
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * What a `step_up` answer turns into. The answer is the opened approval, so no further call opens one. By
 * default the call is denied with the approval id in the reason (`approvalIdOf` reads it); with `waitInline` the
 * hook first waits on a pending approval for up to `maxMs` (less when `waitUntil` comes sooner), and an approval
 * that is approved inside the wait is redeemed (`redeemApproval`): only a consumed approval allows the call.
 * Without `waitInline` nothing is redeemed, an already approved approval included: it is denied with its id. It
 * remembers nothing: the hook does that for a call this allows.
 */
export async function pauseCall(
  governance: Governance,
  call: PausedCall,
  config: PauseConfig,
  signal: AbortSignal
): Promise<PauseOutcome> {
  const { toolRef, approval } = call;
  if ((approval as unknown) === null) {
    return {
      allow: false,
      output: deny(
        'api_error',
        `POST /v1/decisions for ${toolRef} answered a step_up with approval null.`
      ),
    };
  }
  if (approval === undefined) {
    return {
      allow: false,
      output: deny(
        'step_up_unsupported',
        `${toolRef} needs approval, and the deployment opened none.`
      ),
    };
  }
  if (!isCarriableApprovalId(approval.id)) {
    return {
      allow: false,
      output: deny(
        'api_error',
        `POST /v1/decisions for ${toolRef} answered an approval id the adapter cannot carry.`
      ),
    };
  }
  const id = approval.id;
  // Only a tool the caller executes has a resume token to consume. When the deployment executes it, nothing
  // here can run the call after an approval, so the call is refused. The approval is withdrawn (best effort)
  // only when this decision opened it (`created`), as the contract says; one this decision only matched is left
  // open, and the denial carries its id.
  if (!approval.resume_token_will_issue) {
    const refusal = `${toolRef} is run by the deployment after an approval, not by this process.`;
    if (!approval.created) {
      return denyWithHandle(
        'not_locally_executable',
        id,
        `${refusal} This decision did not open the approval, so it is not withdrawn.`
      );
    }
    let withdrawn: WithdrawOutcome | 'aborted';
    try {
      withdrawn = await untilAborted(withdrawApproval(governance, id), signal);
    } catch (error) {
      // A failed principal check: the withdraw was not sent, so the approval is still open.
      return {
        allow: false,
        output: failureDenial(error, 'POST /v1/approvals/{id}/withdraw', approvalHandle(id)),
      };
    }
    if (withdrawn === 'aborted' || !withdrawn.ok) {
      const why =
        withdrawn === 'aborted'
          ? 'the hook was aborted first'
          : withdrawn.reason === 'unreachable'
            ? 'the deployment could not be reached'
            : `the deployment refused it (${String(withdrawn.status)} ${String(withdrawn.code)})`;
      governance.report(
        new GovernanceError(
          'withdraw_failed',
          `The approval ${id} for ${toolRef} may still be open: its withdraw failed, because ${why}.`
        )
      );
      return denyWithHandle(
        'not_locally_executable',
        id,
        `${refusal} Withdrawing the approval failed, so it may still be open.`
      );
    }
    return { allow: false, output: deny('not_locally_executable', refusal) };
  }

  const subject = `${toolRef} needs approval`;
  let state: string = approval.state;
  let pending = 'which is pending';
  const maxMs = config.waitInline?.maxMs;
  if (state === 'pending' && maxMs !== undefined) {
    // The wait ends early enough to leave `redeemMarginMs` of the hook's time for redeeming what it waited for.
    const budget =
      config.waitUntil === undefined ? maxMs : Math.min(maxMs, config.waitUntil - Date.now());
    const waited = await waitForResolution(governance, id, Math.max(0, budget), signal);
    if ('output' in waited) return { allow: false, output: waited.output };
    state = waited.state;
    pending = `which was still pending after ${String(Math.max(0, Math.round(budget)))} ms`;
  }

  switch (state) {
    case 'pending':
      return denyWithHandle('approval_required', id, `${subject}, ${pending}.`);
    case 'rejected':
      return denyWithHandle('approval_rejected', id, `${subject}, and it was rejected.`);
    case 'expired':
      return denyWithHandle('approval_expired', id, `${subject}, and it expired.`);
    case 'withdrawn':
      return denyWithHandle('approval_withdrawn', id, `${subject}, and it was withdrawn.`);
    case 'consumed':
      return denyWithHandle('approval_consumed', id, `${subject}, and it was consumed.`);
    case 'approved': {
      // Redeeming is the opt-in: without `waitInline` an approved approval is denied with its handle, and the
      // resume worker redeems it.
      if (maxMs === undefined) {
        return denyWithHandle(
          'approval_required',
          id,
          `${subject}, which is approved, and this hook redeems an approval only with waitInline.`
        );
      }
      const redeemed = await redeemApproval(
        governance,
        {
          approvalId: id,
          toolRef,
          digest: call.digest,
          arguments: call.arguments,
          sessionId: call.sessionId,
          toolUseId: call.toolUseId,
          agentId: call.agentId,
        },
        signal
      );
      return redeemed.ok
        ? { allow: true, approvalId: id }
        : { allow: false, output: redeemed.output };
    }
    default:
      return {
        allow: false,
        output: deny(
          'api_error',
          `POST /v1/decisions for ${toolRef} answered an unknown approval state.`
        ),
      };
  }
}

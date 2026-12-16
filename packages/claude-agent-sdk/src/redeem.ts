/**
 * Redeeming an approved approval: the one path that turns an approval into permission to run the call.
 *
 * In order: read the Resumption, verify its signature against the deployment's key set and against the
 * `tool_ref` and the argument digest of the call about to run, take the resume token from the signed payload (a
 * tool the deployment runs has none, so it is denied), check that
 * its continuation echoes the session and the agent that opened the approval (and, for the strict match, its
 * `tool_use_id`), apply the replay guard, then `/consume`. Only a `consume` the deployment answered is a yes.
 * Every other outcome is a denial, and a `consume` whose outcome is unknown is one too: it is never read as an
 * allow.
 *
 * Two callers: the inline wait (strict match) and the hook's retry of an approved call (`retry.ts`, retry match).
 */
import { ResumptionError, verifyResumption } from '@noblecloak/client';
import type { ResumptionPayload } from '@noblecloak/client';
import { isTransient } from '@noblecloak/client/governance-api';
import type { Problem } from '@noblecloak/client/governance-api';
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { deny, failureDenial, untilAborted } from './denial.js';
import type { DenialCode } from './denial.js';
import { GovernanceError, messageOf } from './errors.js';
import type { Governance } from './governance.js';
import { approvalHandle } from './handle.js';

/** The call an approval is redeemed for. */
export interface RedeemCall {
  readonly approvalId: string;
  readonly toolRef: string;
  /** `argDigest` of `arguments`: what the Resumption must be bound to. */
  readonly digest: string;
  /** The arguments the call is about to run with; `/consume` recomputes the identity from them. */
  readonly arguments: Record<string, unknown>;
  /** The session and the `tool_use_id` of this call, which the approval's correlation must echo. */
  readonly sessionId: string;
  readonly toolUseId: string;
  /** The subagent making the call; undefined for the main agent. */
  readonly agentId?: string | undefined;
  /**
   * How the approval's continuation must echo the call. `strict` (default): same session, agent and
   * `tool_use_id`, the call the approval was opened for (the inline wait). `retry`: same session and agent, any
   * `tool_use_id`, because the model's retry of an approved call carries a new one.
   */
  readonly match?: 'strict' | 'retry' | undefined;
}

export type RedeemOutcome =
  /** The approval is consumed; the call may run. */
  | { readonly ok: true }
  /** The call must not run: the denial to return, which carries the approval id. */
  | { readonly ok: false; readonly output: HookJSONOutput };

/** What `getResumption` answers for an approval that has no Resumption to give. */
function resumptionRefusal(problem: Problem): { code: DenialCode; text: string } {
  const said = `GET /v1/approvals/{id}/resumption answered ${String(problem.status)} ${problem.code}.`;
  switch (problem.code) {
    case 'obligation_expired':
    case 'continuation_expired':
      return { code: 'approval_expired', text: said };
    case 'obligation_withdrawn':
      return { code: 'approval_withdrawn', text: said };
    case 'already_resumed':
      return { code: 'approval_consumed', text: said };
    case 'not_found':
      return { code: 'approval_unavailable', text: said };
    default:
      return { code: 'api_error', text: said };
  }
}

/** The denial a Resumption that fails verification stands for. */
function verificationRefusal(error: unknown): { code: DenialCode; text: string } {
  if (!(error instanceof ResumptionError)) {
    return { code: 'resumption_invalid', text: `The Resumption could not be verified.` };
  }
  const said = `The Resumption was refused (${error.code}).`;
  switch (error.code) {
    case 'expired':
      return { code: 'approval_expired', text: said };
    case 'not_approved':
      return { code: 'approval_rejected', text: said };
    case 'tool_mismatch':
      return { code: 'tool_mismatch', text: said };
    case 'digest_mismatch':
      return { code: 'digest_mismatch', text: said };
    case 'replayed':
      return { code: 'approval_replayed', text: said };
    default:
      return { code: 'resumption_invalid', text: said };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * How the Resumption's continuation echoes the call: `echoed`, `other_holder` (an adapter continuation in retry
 * mode, but of another session or agent, or, for a strict match, another `tool_use_id`) or `foreign` (not this
 * adapter's pull retry continuation at all).
 */
type Echo = 'echoed' | 'other_holder' | 'foreign';

/**
 * Whether the Resumption's continuation is the one this call opened. Both matches need `kind: claude_agent_sdk`,
 * `delivery: pull`, `mode: retry`, the same `session_id` and the same `agent_id` (both absent, or equal); the
 * strict match also needs the same `tool_use_id`, the retry match does not compare it.
 */
function echoOf(payload: ResumptionPayload, call: RedeemCall): Echo {
  const continuation: unknown = payload.continuation;
  if (!isRecord(continuation)) return 'foreign';
  const { kind, delivery, correlation } = continuation;
  if (kind !== 'claude_agent_sdk' || delivery !== 'pull' || !isRecord(correlation)) {
    return 'foreign';
  }
  if (correlation.mode !== 'retry') return 'foreign';
  const sameHolder =
    correlation.session_id === call.sessionId && correlation.agent_id === call.agentId;
  const sameCall = call.match === 'retry' || correlation.tool_use_id === call.toolUseId;
  return sameHolder && sameCall ? 'echoed' : 'other_holder';
}

/**
 * Redeems the approval `call.approvalId` for `call`. See the module comment for the order; it never throws
 * for a `/v1` failure and never returns `ok` unless `/consume` answered.
 */
export async function redeemApproval(
  governance: Governance,
  call: RedeemCall,
  signal: AbortSignal
): Promise<RedeemOutcome> {
  const handle = approvalHandle(call.approvalId);
  const refuse = (code: DenialCode, text: string): RedeemOutcome => ({
    ok: false,
    output: deny(code, `${text} ${handle}`),
  });
  const aborted = (what: string): RedeemOutcome =>
    refuse('aborted', `${what} was not answered before the hook was aborted.`);

  // 1. The Resumption.
  let signature: string;
  try {
    const read = await untilAborted(governance.api.getResumption(call.approvalId), signal);
    if (read === 'aborted') return aborted('The Resumption');
    if (!read.ok) {
      if (isTransient(read)) {
        return refuse('unreachable', `GET the Resumption answered ${String(read.problem.status)}.`);
      }
      const { code, text } = resumptionRefusal(read.problem);
      return refuse(code, text);
    }
    if (!isRecord(read.data) || typeof read.data.signature !== 'string') {
      return refuse('resumption_invalid', 'The Resumption carries no signature.');
    }
    signature = read.data.signature;
  } catch (error) {
    return { ok: false, output: failureDenial(error, 'GET the Resumption', handle) };
  }

  // 2. Its signature, against the key set and against what is about to run. The key set is read for each
  // redemption, so a rotated key needs no restart.
  let payload: ResumptionPayload;
  try {
    const jwks = await untilAborted(governance.api.jwks(), signal);
    if (jwks === 'aborted') return aborted('The key set');
    payload = await verifyResumption(signature, jwks, {
      tool_ref: call.toolRef,
      arg_digest: call.digest,
    });
  } catch (error) {
    if (error instanceof ResumptionError) {
      const { code, text } = verificationRefusal(error);
      return refuse(code, text);
    }
    return { ok: false, output: failureDenial(error, 'GET the key set', handle) };
  }
  if (payload.approval_id !== call.approvalId) {
    return refuse('resumption_invalid', 'The Resumption is for another approval.');
  }
  // The resume token comes from the signed payload, never from the unsigned body of the read. Only a tool the
  // caller executes has one; without it the deployment runs the tool and there is nothing here to consume.
  const resumeToken = payload.resume_token;
  if (typeof resumeToken !== 'string' || resumeToken === '') {
    return refuse(
      'not_locally_executable',
      `${call.toolRef} is run by the deployment after an approval, not by this process.`
    );
  }

  // 3. The correlation. Checked before the replay guard, so a Resumption presented by the wrong session does
  // not use up the approval of the right one. In a retry, a session or agent other than the one that opened the
  // approval is `approval_other_session` (the approval is held by that other session, and nothing is consumed).
  const echo = echoOf(payload, call);
  if (echo !== 'echoed') {
    return call.match === 'retry' && echo === 'other_holder'
      ? refuse(
          'approval_other_session',
          'Another session or agent holds an approval for this exact call.'
        )
      : refuse(
          'correlation_mismatch',
          'The approval was opened for another session or another call.'
        );
  }

  // 4. The replay guard: this process acts on one Resumption once.
  if (!governance.replayGuard.firstUse(payload.approval_id, new Date(payload.expires_at))) {
    return refuse('approval_replayed', 'This process already acted on the approval.');
  }

  // 5. Consume. Past this point the approval may be spent, so an outcome that is not an answer is unknown,
  // with two exceptions where the deployment provably did not process a /consume: no request was sent (the
  // token was refused or could not be obtained), or the deployment answered 429 (rate limited before
  // processing). Those release the replay guard, so the next identical call redeems the still-approved
  // approval; every other failure keeps it used up.
  let failure: string;
  try {
    const consumed = await untilAborted(
      governance.api.consume(call.approvalId, resumeToken, call.toolRef, call.arguments),
      signal
    );
    if (consumed === 'aborted') {
      failure = 'the hook was aborted before /consume answered';
    } else if (consumed.ok) {
      // A ConsumeResult says which approval it consumed and for what: anything else is not this call's yes.
      const result: unknown = consumed.data;
      if (
        isRecord(result) &&
        result.state === 'consumed' &&
        result.approval_id === call.approvalId &&
        result.tool_ref === call.toolRef &&
        result.action_digest === call.digest
      ) {
        return { ok: true };
      }
      failure = 'its answer was not the consumption of this approval for this call';
      governance.report(
        new GovernanceError(
          'consume_unknown',
          `The approval ${call.approvalId} for ${call.toolRef} may be spent: ${failure}. The call was denied.`
        )
      );
      return refuse(
        'consume_mismatch',
        `POST /consume answered 200, but ${failure}, so the call was denied.`
      );
    } else if (consumed.problem.status === 429) {
      governance.replayGuard.release(payload.approval_id);
      return refuse(
        'unreachable',
        `POST /consume answered 429 ${consumed.problem.code}: the deployment did not process it, so nothing was consumed.`
      );
    } else if (isTransient(consumed)) {
      failure = `/consume answered ${String(consumed.problem.status)} ${consumed.problem.code}`;
    } else {
      return refuse(
        'consume_refused',
        `POST /consume answered ${String(consumed.problem.status)} ${consumed.problem.code}.`
      );
    }
  } catch (error) {
    if (governance.sentNothing(error)) {
      governance.replayGuard.release(payload.approval_id);
      // A principal that changed between the Resumption read and /consume is a configuration fault the
      // operator must see, as the unknown outcome of a /consume is.
      if (error instanceof GovernanceError) governance.report(error);
      return {
        ok: false,
        output: failureDenial(
          error,
          'POST /consume',
          `${handle} Nothing was sent, so nothing was consumed.`
        ),
      };
    }
    failure = `/consume could not be reached (${messageOf(error)})`;
  }
  governance.report(
    new GovernanceError(
      'consume_unknown',
      `The approval ${call.approvalId} for ${call.toolRef} may be spent: ${failure}. The call was denied.`
    )
  );
  return refuse(
    'consume_unknown',
    `Whether the approval was consumed is unknown, so the call was denied: ${failure}.`
  );
}

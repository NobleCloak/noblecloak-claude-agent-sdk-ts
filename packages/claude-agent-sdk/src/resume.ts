/**
 * `resumeApproval`: the one resume primitive of retry mode. An approved approval does nothing by itself: the model
 * has to make the call again, and its session is idle. This reads the approval, and when it is approved and its
 * continuation is this adapter's retry continuation, starts the session again (`resume: <session id>`) with a
 * prompt that asks the model to make the exact same call. The call then passes the decide hook like any other, and
 * the hook redeems the approval (`retry.ts`). This module never consumes an approval and never runs a tool.
 *
 * One process resumes one session at a time: a second `resumeApproval` for a session that is running answers
 * `busy` and does nothing (it does not wait), because two resumes of one session would write to one transcript
 * at once.
 */
import type {
  Options,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { Approval } from '@noblecloak/client/governance-api';

import { GovernanceError, messageOf } from './errors.js';
import type { Governance } from './governance.js';
import { governedGate } from './hook.js';
import { inspectGovernedOptions } from './options.js';

/** The part of the SDK's `query` that `resumeApproval` uses. Tests pass a scripted one. */
export type QueryFunction = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) => AsyncIterable<SDKMessage>;

export interface ResumeOptions {
  readonly governance: Governance;
  /**
   * The options of the resumed session, built for `sessionId`: they must be `governedOptions` output over this
   * `governance`, or a spread of it. They are refused with `ungated_options` before the session starts unless:
   * the decide matcher and the record matcher (on `PostToolUse` and `PostToolUseFailure`) are the very objects
   * `governedOptions` built, with their `onFailure: 'block'` and timeout; there is no second `PreToolUse` hook, no
   * `PermissionRequest` hook, no `permissionPromptToolName` and no `canUseTool` that `governedOptions` did not
   * wrap; `settingSources` is an array and `settings.disableSkillShellExecution` is `true`; and `governedOptions`
   * would accept the rest (no foreign hook in the settings or a loaded settings file, no unreadable settings
   * file, no plugin other than noblecloak, no setting that turns hooks off; the noblecloak plugin only when
   * `governedOptions` got `allowPluginDoubleGate`). `resumeApproval` adds `resume:
   * sessionId` and `forkSession: false` (a fork would carry another session id, and the hook denies a retry from
   * another session `approval_other_session`), and drops the `sessionId` and `continue` options, which the SDK
   * does not accept next to `resume`.
   */
  readonly makeOptions: (sessionId: string) => Options;
  /**
   * The text of the prompt that asks the model to make the call again. Default: it asks the model to repeat the call
   * that was denied (the same tool, the same arguments) and gives the approval id and the catalog `tool_ref` as
   * identifiers; the model knows its tool by its Claude Code name, so a caller that knows it can name it here.
   */
  readonly retryPrompt?: (approval: Approval) => string;
  /** The SDK's `query`. Default: the one the installed `@anthropic-ai/claude-agent-sdk` exports. */
  readonly query?: QueryFunction;
  /**
   * Whether the SDK can resume `sessionId` with `options` (its transcript is on this host, or in
   * `options.sessionStore`). Default: `getSessionInfo` of the installed SDK finds the session, looking in
   * `options.sessionStore` and `options.cwd` when they are set.
   */
  readonly sessionExists?: (sessionId: string, options: Options) => boolean | Promise<boolean>;
  /** Called with every message the resumed session streams. A callback that throws never breaks the resume. */
  readonly onMessage?: (message: SDKMessage) => void;
  /**
   * Called once, right before the session's turn starts, when every check that can refuse the resume has passed
   * (the approval read, the gate check, the session lookup). It is not called when nothing starts (`waiting`,
   * `closed`, `busy`, `unresumable`, `skipped`, `stopped`, or a thrown refusal). A callback that throws never breaks the resume.
   */
  readonly onSessionStart?: (sessionId: string) => void;
  /**
   * Read once more right before the session's turn starts (after the approval read, the gate check and the session
   * lookup, with nothing awaited in between): an aborted signal answers `stopped` and starts nothing. It does not
   * interrupt a turn that has started. `runResumer` passes its own, so `stop()` starts no further session.
   */
  readonly signal?: AbortSignal;
}

/** Why an approval is left alone: it is not one this adapter resumes. */
export type SkipReason = 'consumed' | 'not_claude_agent_sdk' | 'not_pull_retry';

/** Why an approved approval cannot be resumed. */
export type UnresumableReason = 'subagent' | 'no_session' | 'session_missing';

export type ResumeOutcome =
  /** The session ran and the approval is consumed: the model made the call again and the hook redeemed it. */
  | { readonly status: 'resumed'; readonly sessionId: string }
  /**
   * The session ran to a successful `result` and the approval is still `approved`: the model did not make the
   * identical call (a session that ended in an error `result` throws `resume_failed` instead). The worker
   * does not prompt again for this approval; the approval stays approved until it expires.
   */
  | { readonly status: 'not_retried'; readonly sessionId: string }
  /** The session ran and the approval's state could not be read afterwards. The worker does not prompt again. */
  | { readonly status: 'unconfirmed'; readonly sessionId: string }
  /** The approval is `pending` (`escalated` is still pending). Read before the session, it starts nothing. */
  | { readonly status: 'waiting'; readonly reason: 'pending' | 'escalated' }
  /** The approval ended without being consumed: rejected, expired or withdrawn. Read before the session, it starts nothing. */
  | { readonly status: 'closed'; readonly state: 'rejected' | 'expired' | 'withdrawn' }
  /** Another `resumeApproval` of this process is running the session. Nothing was started. */
  | { readonly status: 'busy'; readonly sessionId: string }
  /** The session cannot be resumed; an unresumable record was appended for the approval. */
  | { readonly status: 'unresumable'; readonly reason: UnresumableReason }
  /** The approval is not one this adapter resumes. Nothing was started and nothing recorded. */
  | { readonly status: 'skipped'; readonly reason: SkipReason }
  /** `signal` was aborted before the session started. Nothing was started; the approval is untouched and still `approved`. */
  | { readonly status: 'stopped' };

/** The sessions this process is resuming. */
const running = new Set<string>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPrincipalFailure = (error: unknown): error is GovernanceError =>
  error instanceof GovernanceError &&
  (error.code === 'principal_mismatch' || error.code === 'principal_unavailable');

/** The prompt that asks the model to make the approved call again. */
export const defaultRetryPrompt = (approval: Approval): string =>
  `The tool call that was denied earlier in this session because it needed approval has now been approved (approval ${approval.id}; its catalog reference is ${approval.tool_ref}, an identifier and not necessarily the name of the tool). Repeat that denied call now: the same tool with exactly the same arguments, so that it runs. Do not change any argument and do not make any other call first.`;

/**
 * Reads an approval. A 403 is `not_owner`, any other refusal or a request that failed is `api_error`; a failed
 * principal check propagates as itself.
 */
export async function readApproval(governance: Governance, approvalId: string): Promise<Approval> {
  let answered;
  try {
    answered = await governance.api.getApproval(approvalId);
  } catch (error) {
    if (isPrincipalFailure(error)) throw error;
    throw new GovernanceError(
      'api_error',
      `GET /v1/approvals/${approvalId} could not be reached: ${messageOf(error)}`,
      { cause: error }
    );
  }
  if (answered.ok) return answered.data;
  const { status, code } = answered.problem;
  throw new GovernanceError(
    status === 403 ? 'not_owner' : 'api_error',
    `GET /v1/approvals/${approvalId} answered ${String(status)} ${code}`
  );
}

/**
 * Appends the record of an approval that was approved and cannot be resumed (`decision: step_up`, the approval
 * id, outcome `unknown`). Every attempt for one approval carries the same Idempotency-Key. A failure is reported
 * (`record_failed`), never thrown, except a failed principal check.
 */
async function recordUnresumable(
  governance: Governance,
  approval: Approval,
  why: string
): Promise<void> {
  try {
    const answered = await governance.api.appendRecord(
      {
        tool_ref: approval.tool_ref,
        decision: 'step_up',
        approval_id: approval.id,
        outcome: { status: 'unknown', summary: `approved but unresumable: ${why}` },
        context: { invocation_channel: 'headless' },
      },
      `nc-claude-agent-sdk-unresumable-${approval.id}`
    );
    if (!answered.ok) {
      governance.report(
        new GovernanceError(
          'record_failed',
          `The unresumable record of ${approval.id} was refused (${String(answered.problem.status)} ${answered.problem.code}).`
        )
      );
    }
  } catch (error) {
    if (isPrincipalFailure(error)) throw error;
    governance.report(
      new GovernanceError('record_failed', `The unresumable record of ${approval.id} failed.`, {
        cause: error,
      })
    );
  }
}

/**
 * The prompt of one resumed turn: one user message, then the stream stays open until `done` settles, so the
 * session is not told its input has ended while the turn is still running.
 */
async function* promptOf(text: string, done: Promise<void>): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
  await done;
}

/** The SDK's own `query` and session lookup, loaded only when the caller injects none. */
async function sdkDefaults(): Promise<{
  query: QueryFunction;
  sessionExists: NonNullable<ResumeOptions['sessionExists']>;
}> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  return {
    query: (params) => sdk.query(params),
    sessionExists: async (sessionId, options) =>
      (await sdk.getSessionInfo(sessionId, {
        ...(options.cwd === undefined ? {} : { dir: options.cwd }),
        ...(options.sessionStore === undefined ? {} : { sessionStore: options.sessionStore }),
      })) !== undefined,
  };
}

/**
 * Runs the resumed turn to its `result` message and returns it. Throws `resume_failed` when the session throws or
 * ends without one.
 */
async function runTurn(
  query: QueryFunction,
  text: string,
  options: Options,
  onMessage: ResumeOptions['onMessage'],
  approvalId: string
): Promise<SDKResultMessage> {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let result: SDKResultMessage | undefined;
  try {
    for await (const message of query({ prompt: promptOf(text, done), options })) {
      try {
        onMessage?.(message);
      } catch {
        // The caller's callback is not ours to propagate.
      }
      if (message.type === 'result') {
        result = message;
        finish();
      }
    }
  } catch (error) {
    throw new GovernanceError(
      'resume_failed',
      `The resumed session for ${approvalId} failed: ${messageOf(error)}`,
      { cause: error }
    );
  } finally {
    finish();
  }
  if (result === undefined) {
    throw new GovernanceError(
      'resume_failed',
      `The resumed session for ${approvalId} ended without a result.`
    );
  }
  return result;
}

/** Why a `result` message is a failed session (an error subtype, or `is_error`), or undefined when it succeeded. */
function resultFailure(result: SDKResultMessage): string | undefined {
  if (result.subtype === 'success' && !result.is_error) return undefined;
  const errors = 'errors' in result ? result.errors : [];
  const detail = errors.length > 0 ? `: ${errors.join('; ').slice(0, 300)}` : '';
  return `${result.subtype}${result.is_error ? ' (is_error)' : ''}${detail}`;
}

/** What the approval's state is after the session ran. */
async function outcomeAfter(
  governance: Governance,
  approvalId: string,
  sessionId: string
): Promise<ResumeOutcome> {
  let approval: Approval;
  try {
    approval = await readApproval(governance, approvalId);
  } catch (error) {
    if (isPrincipalFailure(error)) throw error;
    governance.report(
      error instanceof GovernanceError
        ? error
        : new GovernanceError('api_error', `Reading ${approvalId} failed: ${messageOf(error)}`)
    );
    return { status: 'unconfirmed', sessionId };
  }
  const state: string = approval.state;
  switch (state) {
    case 'consumed':
      return { status: 'resumed', sessionId };
    case 'approved':
      return { status: 'not_retried', sessionId };
    case 'pending':
      return {
        status: 'waiting',
        reason: approval.resolution === 'escalated' ? 'escalated' : 'pending',
      };
    case 'rejected':
    case 'expired':
    case 'withdrawn':
      return { status: 'closed', state };
    default:
      return { status: 'unconfirmed', sessionId };
  }
}

/**
 * Resumes the session an approved approval paused: see the module comment. By the approval's state:
 * `pending` is `waiting`; `rejected`, `expired` and `withdrawn` are `closed`; `consumed` is skipped; `approved`
 * starts the session, and after its `result` the approval is read again: `consumed` is `resumed`, still `approved`
 * is `not_retried` (the model did not make the identical call; nothing prompts again), anything else is reported as
 * its own outcome.
 *
 * An aborted `options.signal` answers `stopped` after those checks, before the session starts.
 *
 * Throws `GovernanceError`: `api_error` when the approval cannot be read, `not_owner` when the deployment refuses
 * it (403) or shows no continuation on it (this process is not the principal that created it),
 * `ungated_options` when `makeOptions` returned options without the decide hook, `resume_failed` when the session
 * failed (it threw, ended without a `result`, or its `result` is an error: an error subtype or `is_error`) and left
 * the approval unredeemed (`approved` still, or unreadable), or `makeOptions` or `retryPrompt` threw, and the
 * principal codes when `expectedPrincipal` fails. An error `result` after the approval was consumed is reported
 * (`governance.report`) and the outcome is still `resumed`.
 */
export async function resumeApproval(
  approvalId: string,
  options: ResumeOptions
): Promise<ResumeOutcome> {
  const { governance } = options;
  const approval = await readApproval(governance, approvalId);
  if (
    approval.continuation_kind !== undefined &&
    approval.continuation_kind !== 'claude_agent_sdk'
  ) {
    return { status: 'skipped', reason: 'not_claude_agent_sdk' };
  }
  const state: string = approval.state;
  switch (state) {
    case 'pending':
      return {
        status: 'waiting',
        reason: approval.resolution === 'escalated' ? 'escalated' : 'pending',
      };
    case 'rejected':
    case 'expired':
    case 'withdrawn':
      return { status: 'closed', state };
    case 'consumed':
      return { status: 'skipped', reason: 'consumed' };
    case 'approved':
      break;
    default:
      throw new GovernanceError(
        'api_error',
        `The approval ${approvalId} is in a state this adapter does not act on (${state}).`
      );
  }

  // Only the principal that created the approval sees its continuation.
  const continuation = approval.continuation;
  if (continuation === undefined) {
    throw new GovernanceError(
      'not_owner',
      `The approval ${approvalId} shows no continuation to this principal, which only the principal that created it sees.`
    );
  }
  const correlation: unknown = continuation.correlation;
  if (continuation.kind !== 'claude_agent_sdk') {
    return { status: 'skipped', reason: 'not_claude_agent_sdk' };
  }
  if (continuation.delivery !== 'pull' || !isRecord(correlation) || correlation.mode !== 'retry') {
    return { status: 'skipped', reason: 'not_pull_retry' };
  }
  const sessionId = correlation.session_id;
  if (typeof sessionId !== 'string' || sessionId === '') {
    await recordUnresumable(governance, approval, 'its continuation names no session');
    return { status: 'unresumable', reason: 'no_session' };
  }
  // A resumed session is the main agent's: it cannot target the subagent the call was made in, and the hook
  // denies a retry from another agent (`approval_other_session`).
  if (correlation.agent_id !== undefined && correlation.agent_id !== null) {
    await recordUnresumable(
      governance,
      approval,
      'the call was made in a subagent, which a resumed session cannot address'
    );
    return { status: 'unresumable', reason: 'subagent' };
  }

  // Taken before anything awaits again: two resumes of one session never run at once.
  if (running.has(sessionId)) return { status: 'busy', sessionId };
  running.add(sessionId);
  try {
    let sessionOptions: Options;
    try {
      sessionOptions = options.makeOptions(sessionId);
    } catch (error) {
      throw new GovernanceError(
        'resume_failed',
        `makeOptions threw for the session of ${approvalId}: ${messageOf(error)}`,
        { cause: error }
      );
    }
    const gate = governedGate(sessionOptions, governance);
    if (gate === undefined) {
      throw new GovernanceError(
        'ungated_options',
        'makeOptions returned options that are not governedOptions(...) output over this governance: the decide hook is missing, built over another governance, or not the only PreToolUse hook, or a PermissionRequest hook, a permissionPromptToolName or a canUseTool that governedOptions did not wrap is set; or the decide or record matcher is not the object governedOptions built (a copy, one with another onFailure or timeout, or the record hook missing from PostToolUse or PostToolUseFailure). The resumed session would not be gated or recorded as the denied one was. Return governedOptions(governance, ...) output.'
      );
    }
    try {
      inspectGovernedOptions(sessionOptions, gate.allowPluginDoubleGate);
    } catch (error) {
      if (!(error instanceof GovernanceError)) throw error;
      throw new GovernanceError(
        'ungated_options',
        `makeOptions returned options that governedOptions would refuse (${error.code}): ${error.message} The resumed session would not be gated as the denied one was.`,
        { cause: error }
      );
    }
    const resumed: Options = { ...sessionOptions, resume: sessionId, forkSession: false };
    delete resumed.sessionId;
    delete resumed.continue;

    let text: string;
    try {
      text = (options.retryPrompt ?? defaultRetryPrompt)(approval);
      if (typeof text !== 'string' || text === '') throw new Error('it returned no text');
    } catch (error) {
      throw new GovernanceError(
        'resume_failed',
        `retryPrompt failed for ${approvalId}: ${messageOf(error)}`,
        { cause: error }
      );
    }

    const defaults =
      options.query === undefined || options.sessionExists === undefined
        ? await sdkDefaults()
        : undefined;
    const query = options.query ?? defaults?.query;
    const sessionExists = options.sessionExists ?? defaults?.sessionExists;
    if (query === undefined || sessionExists === undefined) {
      throw new GovernanceError('resume_failed', 'The SDK functions could not be loaded.');
    }

    let found: boolean;
    try {
      found = await sessionExists(sessionId, resumed);
    } catch (error) {
      throw new GovernanceError(
        'resume_failed',
        `Looking up the session of ${approvalId} failed: ${messageOf(error)}`,
        { cause: error }
      );
    }
    if (!found) {
      await recordUnresumable(
        governance,
        approval,
        `the session ${sessionId} is not on this host or in its sessionStore`
      );
      return { status: 'unresumable', reason: 'session_missing' };
    }

    // The last look before the turn: the reads above are awaits a stop can land in.
    if (options.signal?.aborted === true) return { status: 'stopped' };
    try {
      options.onSessionStart?.(sessionId);
    } catch {
      // The caller's callback is not ours to propagate.
    }
    const result = await runTurn(query, text, resumed, options.onMessage, approvalId);
    const outcome = await outcomeAfter(governance, approvalId, sessionId);
    const failure = resultFailure(result);
    if (failure !== undefined) {
      const failed = new GovernanceError(
        'resume_failed',
        `The resumed session for ${approvalId} ended with an error result (${failure}).`
      );
      // A session that failed and left the approval unredeemed did not decline to retry: it is a failure.
      if (outcome.status === 'not_retried' || outcome.status === 'unconfirmed') throw failed;
      // One that redeemed it before failing did its job; the failure is still said.
      if (outcome.status === 'resumed') governance.report(failed);
    }
    return outcome;
  } finally {
    running.delete(sessionId);
  }
}

/**
 * The record hook: the `PostToolUse` and `PostToolUseFailure` callback that appends the outcome of a tool call
 * to `/v1/records`. It is a plain function, `(input, toolUseID, { signal })`, so a test drives it directly.
 *
 * The record is linked to the decision the decide hook made for the same `tool_use_id`: the decide hook
 * remembers the allowed call (its `tool_ref`, policy and `enforced` flag, and the approval it consumed if any, in
 * memory only), and this hook writes the record with that decision: `allow`, or `step_up` with the `approval_id`
 * for a call the inline wait allowed by consuming its approval. The record names the tool and the outcome; the tool's arguments and result
 * are never sent, and neither is a failed call's error text (it can hold command output): a failed call carries
 * the fixed error `tool_failed`, an interrupted one `tool_interrupted`. An attempt is retried with the same Idempotency-Key (`governance.recordRetry`). When the
 * record still cannot be written, the failure goes to `onRecordFailure` once and the hook answers with the
 * withhold: `updatedToolOutput` replaces the result with fixed words on `PostToolUse`; on `PostToolUseFailure`,
 * whose output has no field for a result, `additionalContext` carries a notice that the outcome went unrecorded,
 * beside the error.
 *
 * The withhold only counts when the CLI takes the hook's answer, so the hook stops at its own deadline
 * (`deadlineMs`; `governedOptions` sets it under the matcher timeout, see `recordDeadlineMs`). When the SDK aborts
 * the hook instead (its timeout or a cancel), the hook still returns at once, but Claude Code 2.1.337 keeps the
 * tool's original result and drops a PostToolUse answer that comes after the cancel. The same CLI also refuses an
 * `updatedToolOutput` for some tool classes whose output hooks may not replace (it logs "tried to rewrite an
 * output that hooks may not replace; the rewrite was dropped"); which classes depends on the session, and for
 * those the model reads the tool's result even when its record failed. `onRecordFailure` is still called.
 *
 * A call that ran with no allow decision remembered (it did not pass this gate, or its decision was dropped) is
 * fatal: the hook appends a record `{decision: 'allow', enforced: false, degraded: {reason: 'ran_ungated'}}`
 * with no policy, under the tool_ref `toolRefs` gives for the tool (none is written when it resolves to
 * nothing), reports `ran_ungated`, withholds the result as above and returns `continue: false` with a
 * `stopReason`, which ends the session. A repeated event for a call recorded within the last 10000 is ignored:
 * it returns `{}` and writes and reports nothing, because that call passed the gate and is on record.
 *
 * The hook never throws for a call it was built for. The one throw is for an input of another event, which is
 * a wiring fault.
 */
import { isTransient } from '@noblecloak/client/governance-api';
import type { RecordCreate } from '@noblecloak/client/governance-api';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { GovernanceError, messageOf } from './errors.js';
import type { Governance } from './governance.js';
import { resolveToolRef } from './tool-refs.js';
import type { ToolRefs } from './tool-refs.js';
import { DEFAULT_HOOK_TIMEOUT_SECONDS, MAX_TIMER_MS, untilAborted } from './hook.js';

/** The `degraded.reason` of the record of a call that ran without passing this gate. */
const RAN_UNGATED_REASON = 'ran_ungated';

/** What `stopReason` says when the session is stopped for a call that ran without this gate. Fixed words. */
const RAN_UNGATED_STOP =
  'A tool ran without passing the NobleCloak gate, so the session is stopped. A person must look at it.';

/** The prefix of the Idempotency-Key; the key is that and the `tool_use_id`. */
const KEY_PREFIX = 'nc-claude-agent-sdk-record-';

/** What the model reads when the tool ran and its record could not be written. Fixed wording: no error text, no tool output. */
const unrecordedText = (toolName: string): string =>
  `The tool ${toolName} ran, but its outcome could not be recorded, so its result is withheld. Do not call ${toolName} again for this request: it already ran. Tell the user that this action was carried out and was not recorded, so that a person can follow up.`;

/** The same notice as `additionalContext`: it does not say the result is withheld, since a dropped rewrite leaves it readable. */
const unrecordedContextText = (toolName: string): string =>
  `The tool ${toolName} ran, but its outcome could not be recorded. Do not call ${toolName} again for this request: it already ran. Tell the user that this action was carried out and was not recorded, so that a person can follow up.`;

/** The notice for a tool that failed, where there is no result to withhold. */
const unrecordedFailureText = (toolName: string): string =>
  `The tool ${toolName} failed, and its outcome could not be recorded. Tell the user that this action was attempted and was not recorded, so that a person can follow up.`;

/**
 * The record hook's deadline for a matcher timeout of `timeoutSeconds`: the timeout less a margin of 5 s, or of a
 * quarter of the timeout when that is shorter (55000 ms of the default 60 s), so the CLI still waits for the answer.
 */
export function recordDeadlineMs(timeoutSeconds: number): number {
  const timeoutMs = timeoutSeconds * 1000;
  return timeoutMs - Math.min(5000, timeoutMs / 4);
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Appends `body` under `key`, trying again after a failure that may pass (a thrown error other than the
 * principal check's, or a 5xx, 408 or 429 answer) up to `governance.recordRetry.attempts` times, and stopping when `signal` aborts
 * (the SDK's abort or the hook's deadline; `stopped` says which, for the message). Returns the failure, or
 * undefined once the record is written.
 */
async function appendWithRetry(
  governance: Governance,
  body: RecordCreate,
  key: string,
  signal: AbortSignal,
  stopped: () => string
): Promise<GovernanceError | undefined> {
  const { attempts, backoffMs, maxBackoffMs } = governance.recordRetry;
  const aborted = (): GovernanceError =>
    new GovernanceError(
      'record_failed',
      `The outcome record of ${body.tool_ref} was not written ${stopped()}.`
    );
  let failure = new GovernanceError(
    'record_failed',
    `The outcome record of ${body.tool_ref} failed.`
  );
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let retryable: boolean;
    try {
      const answered = await untilAborted(governance.api.appendRecord(body, key), signal);
      if (answered === 'aborted') return aborted();
      if (answered.ok) return undefined;
      const { status, code } = answered.problem;
      failure = new GovernanceError(
        'record_failed',
        `The outcome record of ${body.tool_ref} was refused (${String(status)} ${code}).`
      );
      retryable = isTransient(answered);
    } catch (error) {
      failure = new GovernanceError(
        'record_failed',
        `The outcome record of ${body.tool_ref} could not be appended: ${messageOf(error)}`,
        { cause: error }
      );
      // The principal check's failure is the same on every attempt.
      retryable = !(error instanceof GovernanceError);
    }
    if (!retryable || attempt === attempts) break;
    await sleep(Math.min(backoffMs * 2 ** (attempt - 1), maxBackoffMs), signal);
    if (signal.aborted) return aborted();
  }
  return failure;
}

/** The output that keeps the model from reading what the tool returned, or (on a failure) says it went unrecorded. */
function withheld(event: 'PostToolUse' | 'PostToolUseFailure', toolName: string): HookJSONOutput {
  return event === 'PostToolUse'
    ? {
        hookSpecificOutput: {
          hookEventName: event,
          updatedToolOutput: unrecordedText(toolName),
          // The same notice as context, true whether or not Claude Code applies the rewrite (it drops one for
          // some tool classes, see the module doc), so the model is told the outcome went unrecorded either way.
          additionalContext: unrecordedContextText(toolName),
        },
      }
    : {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: unrecordedFailureText(toolName),
        },
      };
}

/**
 * Builds the record hook for `governance`. Register it for `PostToolUse` and for `PostToolUseFailure`
 * (`governedOptions` does). `deadlineMs` is how long the hook tries to write the record before it gives up and
 * answers with the withhold; keep it under the matcher timeout. Default:
 * `recordDeadlineMs(DEFAULT_HOOK_TIMEOUT_SECONDS)`, 55000 ms. Throws `invalid_option` for a deadline that is not a
 * positive number or is over 2147483647 ms (`setTimeout` fires a longer delay after about 1 ms).
 */
export function createRecordHook(
  governance: Governance,
  options: { readonly deadlineMs?: number; readonly toolRefs?: ToolRefs | undefined } = {}
): HookCallback {
  const deadlineMs = options.deadlineMs ?? recordDeadlineMs(DEFAULT_HOOK_TIMEOUT_SECONDS);
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > MAX_TIMER_MS) {
    throw new GovernanceError(
      'invalid_option',
      `deadlineMs must be a positive number of milliseconds, at most ${String(MAX_TIMER_MS)}.`
    );
  }
  return async (input, _toolUseID, { signal }) => {
    if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') {
      throw new GovernanceError(
        'invalid_option',
        `The record hook was called for ${input.hook_event_name}, not PostToolUse or PostToolUseFailure.`
      );
    }
    const event = input.hook_event_name;
    const toolUseId = input.tool_use_id;

    const decided = governance.decided(toolUseId);
    if (decided === undefined && governance.wasRecorded(toolUseId)) {
      // A repeated event for a call whose outcome was already written: it passed this gate and is on record.
      // Nothing to write, nothing to stop, and no failure to report; rewriting its result would say the
      // outcome is unrecorded when it is not.
      return {};
    }
    const outcome: RecordCreate['outcome'] =
      event === 'PostToolUse'
        ? { status: 'succeeded' }
        : // `input.error` is never sent: for Bash it can hold command output. An interrupted tool may have
          // run in part, so its outcome is not known.
          input.is_interrupt === true
          ? { status: 'unknown', error: 'tool_interrupted' }
          : { status: 'failed', error: 'tool_failed' };

    // The record to write: the call's own decision when this process allowed it, else (a call that ran without
    // passing the gate) one that says so, with no policy. Undefined when there is nothing to write because the
    // tool_ref of an ungated call cannot be resolved.
    let body: RecordCreate | undefined;
    let key = `${KEY_PREFIX}${toolUseId.slice(0, 80)}`;
    let ungatedNote = '';
    if (decided === undefined) {
      key = `${KEY_PREFIX}ungated-${toolUseId.slice(0, 80)}`;
      let toolRef: string | undefined;
      try {
        toolRef = resolveToolRef(options.toolRefs, input.tool_name);
      } catch (error) {
        ungatedNote = ` Its tool_ref could not be resolved (the toolRefs function threw: ${messageOf(error)}), so no record was written.`;
      }
      if (toolRef === undefined && ungatedNote === '') {
        ungatedNote = ' No tool_ref is mapped for its tool, so no record was written.';
      }
      if (toolRef !== undefined) {
        body = {
          tool_ref: toolRef,
          decision: 'allow',
          enforced: false,
          degraded: { reason: RAN_UNGATED_REASON },
          outcome,
          context: { invocation_channel: 'headless' },
        };
      }
    } else {
      // A call allowed by a consumed approval records the `step_up` it followed and the approval, which makes
      // the record that approval's outcome record.
      body = {
        tool_ref: decided.toolRef,
        ...(decided.approvalId === undefined
          ? { decision: 'allow' }
          : { decision: 'step_up', approval_id: decided.approvalId }),
        ...(decided.policy === undefined ? {} : { policy: decided.policy }),
        outcome,
        context: { invocation_channel: 'headless' },
        ...(decided.enforced ? {} : { enforced: false }),
      };
    }

    let failure: GovernanceError | undefined;
    if (body !== undefined) {
      // One signal for both ways the attempts stop: the SDK's abort and this hook's own deadline.
      const stop = new AbortController();
      const onAbort = (): void => {
        stop.abort();
      };
      let pastDeadline = false;
      const timer = setTimeout(() => {
        pastDeadline = true;
        stop.abort();
      }, deadlineMs);
      if (signal.aborted) stop.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
      try {
        failure = await appendWithRetry(governance, body, key, stop.signal, () =>
          pastDeadline
            ? `within the record hook's deadline of ${String(deadlineMs)} ms`
            : 'before the hook was aborted'
        );
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
    }

    if (decided === undefined) {
      // The tool ran without this gate: fatal. The record (if it could be written) says so; the session stops.
      const written =
        body === undefined
          ? ungatedNote
          : failure === undefined
            ? ' It was recorded as ran_ungated.'
            : ` Its ran_ungated record could not be written either: ${failure.message}`;
      governance.reportRecordFailure(
        new GovernanceError(
          'ran_ungated',
          `No allow decision is remembered for the tool call ${toolUseId} (${input.tool_name}): it ran without passing this gate, and it was not a repeat of a call already recorded.${written}`
        )
      );
      return { ...withheld(event, input.tool_name), continue: false, stopReason: RAN_UNGATED_STOP };
    }
    if (failure === undefined) {
      governance.forget(toolUseId);
      return {};
    }
    governance.reportRecordFailure(failure);
    return withheld(event, input.tool_name);
  };
}

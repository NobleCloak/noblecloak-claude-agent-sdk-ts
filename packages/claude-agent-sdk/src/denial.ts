/**
 * What the decide hook and the approval path share: the shape of a denial and its code, the wait that ends when
 * the SDK aborts the hook, and the denial a thrown `/v1` failure stands for.
 */
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { GovernanceError } from './errors.js';

/** What a denial's code can be: a code the deployment gave, or one of the adapter's own. */
export type DenialCode =
  | 'unmapped_tool'
  | 'tool_refs_failed'
  | 'invalid_tool_input'
  | 'unreachable'
  | 'api_error'
  | 'aborted'
  | 'digest_mismatch'
  | 'not_locally_executable'
  | 'unknown_decision'
  | 'step_up_unsupported'
  | 'approval_required'
  | 'approval_rejected'
  | 'approval_expired'
  | 'approval_withdrawn'
  | 'approval_consumed'
  | 'approval_replayed'
  | 'approval_unavailable'
  | 'approval_pending'
  | 'approval_other_session'
  | 'continuation_conflict'
  | 'continuation_unsupported'
  | 'continuation_refused'
  | 'resumption_invalid'
  | 'tool_mismatch'
  | 'correlation_mismatch'
  | 'consume_refused'
  | 'consume_unknown'
  | 'consume_mismatch'
  | 'principal_mismatch'
  | 'principal_unavailable'
  | 'denied'
  | (string & {});

export const CODE_PREFIX = 'noblecloak:';
const NOT_RUN = 'The tool was not run.';

export const deny = (code: DenialCode, text: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `${CODE_PREFIX}${code}: ${text} ${NOT_RUN}`,
  },
});

/**
 * The code a denial made by this hook carries, or undefined for any other output (an allow, or a denial
 * another hook made).
 */
export function denialCodeOf(output: HookJSONOutput): DenialCode | undefined {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  if (specific?.hookEventName !== 'PreToolUse' || specific.permissionDecision !== 'deny') {
    return undefined;
  }
  const reason = specific.permissionDecisionReason;
  if (!reason?.startsWith(CODE_PREFIX)) return undefined;
  const end = reason.indexOf(':', CODE_PREFIX.length);
  return end === -1 ? undefined : reason.slice(CODE_PREFIX.length, end);
}

/**
 * Settles with the call's result, or with `aborted` once the SDK aborts the hook (its timeout). The request
 * itself is not cancelled: `GovernanceApi.decide` and `appendRecord` take no `AbortSignal`, so after an abort
 * it runs on and its outcome is dropped. For the decide hook that means the deployment may still record a
 * decision (an allow included) for a call this hook denied as `aborted`; the tool does not run either way.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | 'aborted'> {
  if (signal.aborted) {
    // The abandoned request is not awaited; its failure must not become an unhandled rejection.
    work.catch(() => undefined);
    return Promise.resolve('aborted');
  }
  return new Promise<T | 'aborted'>((resolve, reject) => {
    const onAbort = (): void => {
      resolve('aborted');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

/**
 * The denial a thrown failure of a `/v1` call stands for. `suffix` is appended to the text (the approval
 * handle, for a call that has one).
 */
export function failureDenial(error: unknown, route: string, suffix = ''): HookJSONOutput {
  const tail = suffix === '' ? '' : ` ${suffix}`;
  if (
    error instanceof GovernanceError &&
    (error.code === 'principal_mismatch' || error.code === 'principal_unavailable')
  ) {
    return deny(
      error.code,
      `The principal this process runs as is not the one it must run as.${tail}`
    );
  }
  return deny('unreachable', `${route} could not be reached.${tail}`);
}

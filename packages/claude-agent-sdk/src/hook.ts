/**
 * The decide hook: the `PreToolUse` callback that asks `/v1/decisions` about one tool call and answers the
 * SDK. It is a plain function, `(input, toolUseID, { signal })`, so a test drives it directly.
 *
 * Every path out of it for a `PreToolUse` call that is not a plain `allow` from the deployment is a `deny`: an
 * unmapped tool, a `toolRefs` function that throws, arguments the adapter cannot digest, an unreachable or
 * refusing `/v1`, a success answer that carries no decision object, a digest the server computed differently,
 * an allow that carries an approval handle, a decision the adapter does not act on, and a `step_up`. The one
 * exception to that last case is `waitInline`: a `step_up` whose approval is approved inside the wait and then
 * consumed is allowed (see `pauseCall`). The other exception is the model's retry of an approved call: a 409
 * `continuation_conflict` that names the approval is allowed when that approval is approved and consumed (see
 * `settleRetry`); a retry whose approval is pending is denied `approval_pending`, and one that names nothing
 * `continuation_conflict`. A 200 whose decision has a null where the contract has an object (an `allow` with
 * `policy: null`, a `step_up` with `approval: null`) is denied `api_error`. The one throw is for an input of
 * another event, which `onFailure: 'block'` turns into a block. A failed principal check anywhere else, the withdraw of an approval
 * included, is a denial with the principal code.
 */
import { argDigest, DigestError } from '@noblecloak/client';
import type { JsonValue } from '@noblecloak/client';
import { isTransient } from '@noblecloak/client/governance-api';
import type { Decision, DecisionRequest } from '@noblecloak/client/governance-api';
import type {
  CanUseTool,
  HookCallback,
  HookCallbackMatcher,
  HookJSONOutput,
  Options,
} from '@anthropic-ai/claude-agent-sdk';

import { continuationOf, pauseCall, redeemMarginMs } from './approval.js';
import { deny, denialCodeOf, failureDenial, untilAborted } from './denial.js';
import type { DenialCode } from './denial.js';
import { GovernanceError, messageOf } from './errors.js';
import type { Governance } from './governance.js';
import { isCarriableApprovalId } from './handle.js';
import { settleRetry } from './retry.js';
import { resolveToolRef } from './tool-refs.js';
import type { ToolRefs } from './tool-refs.js';

/** The matcher timeout in seconds: the SDK aborts a hook still running after it. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 60;

/** The longest matcher timeout `governedOptions` accepts, in seconds. */
export const MAX_HOOK_TIMEOUT_SECONDS = 3600;

/** The longest delay `setTimeout` honors: a larger one fires after about 1 ms, which would end the record hook's wait at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

export { denialCodeOf, untilAborted };
export type { DenialCode };

const CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** A fresh object per call: the SDK hands the output to code the adapter does not control, which may edit it. */
const allow = (): HookJSONOutput => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** The callbacks `createDecideHook` built, so options that register one can be told from options that do not. */
const decideHooks = new WeakMap<HookCallback, Governance>();

/** What `governedOptions` knows about a hook matcher object it built. */
interface GovernedMatcher {
  readonly role: 'decide' | 'record';
  readonly governance: Governance;
  readonly timeout: number;
  readonly allowPluginDoubleGate: boolean;
}

/** The matcher objects `governedOptions` built, by identity: a spread of its output keeps them, a copy does not. */
const governedMatchers = new WeakMap<object, GovernedMatcher>();

/** Records `matcher` as one `governedOptions` built (the decide matcher or the record matcher). */
export function markGovernedMatcher(matcher: HookCallbackMatcher, info: GovernedMatcher): void {
  governedMatchers.set(matcher, info);
}

/** Whether `matcher` is the object `governedOptions` built for `role` over `governance`, still blocking on failure with its timeout. */
function isGovernedMatcher(
  matcher: HookCallbackMatcher,
  role: GovernedMatcher['role'],
  governance: Governance | undefined
): GovernedMatcher | undefined {
  const info = governedMatchers.get(matcher);
  if (info?.role !== role) return undefined;
  if (governance !== undefined && info.governance !== governance) return undefined;
  // The object could have been edited after `governedOptions` returned it.
  if (matcher.onFailure !== 'block' || matcher.timeout !== info.timeout) return undefined;
  return info;
}

/**
 * What a resumed session's options must keep of `governedOptions`'s hooks: the decide matcher is the only
 * `PreToolUse` matcher and the very object `governedOptions` built (so its `onFailure: 'block'` and timeout are
 * its own: a copy with `onFailure: 'continue'`, which is the SDK's default, or a short timeout would let a hook
 * failure allow the call), and the record matcher it built is on `PostToolUse` and `PostToolUseFailure`.
 * Returns whether the options were built with `allowPluginDoubleGate`, or undefined when something is missing.
 */
export function governedGate(
  options: Options,
  governance: Governance
): { readonly allowPluginDoubleGate: boolean } | undefined {
  if (!hasDecideGate(options, governance)) return undefined;
  const [only] = options.hooks?.PreToolUse ?? [];
  const decide = only === undefined ? undefined : isGovernedMatcher(only, 'decide', governance);
  if (decide === undefined) return undefined;
  for (const event of ['PostToolUse', 'PostToolUseFailure'] as const) {
    const matchers = options.hooks?.[event] ?? [];
    if (!matchers.some((m) => isGovernedMatcher(m, 'record', governance) !== undefined)) {
      return undefined;
    }
  }
  return { allowPluginDoubleGate: decide.allowPluginDoubleGate };
}

/** The `canUseTool` functions `governedOptions` wrapped (see `markGuardedCanUseTool`). */
const guardedCanUseTools = new WeakSet<CanUseTool>();

/** Records that `canUseTool` is `governedOptions`'s wrapper, which denies an allow that changes the arguments. */
export function markGuardedCanUseTool(canUseTool: CanUseTool): CanUseTool {
  guardedCanUseTools.add(canUseTool);
  return canUseTool;
}

const hasEntries = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

/**
 * Whether `options` is `governedOptions` output over `governance` (or a spread of it) as far as the gate goes: the
 * decide hook that `createDecideHook` built for `governance` is the only `PreToolUse` hook, registered with no tool
 * pattern; there is no `PermissionRequest` hook and no `permissionPromptToolName`; and a `canUseTool`, if set, is
 * the wrapper `governedOptions` made. A second `PreToolUse` hook could rewrite the arguments after the decision, and
 * the other three could change them unseen. Without `governance`, any decide hook counts. Anything else in the
 * options (settings, plugins, agents, the filesystem sources) is not looked at.
 */
export function hasDecideGate(options: Options, governance?: Governance): boolean {
  const matchers = options.hooks?.PreToolUse ?? [];
  const [only] = matchers;
  if (matchers.length !== 1 || only === undefined || only.matcher !== undefined) return false;
  const [hook] = only.hooks;
  if (only.hooks.length !== 1 || hook === undefined || !decideHooks.has(hook)) return false;
  if (governance !== undefined && decideHooks.get(hook) !== governance) return false;
  if (hasEntries(options.hooks?.PermissionRequest)) return false;
  if (options.permissionPromptToolName !== undefined) return false;
  return options.canUseTool === undefined || guardedCanUseTools.has(options.canUseTool);
}

/**
 * Builds the decide hook for `governance`. `toolRefs` names the catalog tool of each Claude Code tool name
 * (see `ToolRefs`). When the SDK aborts the hook the call is denied `aborted`, but the `/v1/decisions` request
 * is not cancelled and the deployment may still have recorded its decision.
 */
export function createDecideHook(
  governance: Governance,
  config: {
    readonly toolRefs?: ToolRefs | undefined;
    /** The inline wait of `governedOptions`'s `waitInline`: the longest the hook blocks on a pending approval. */
    readonly waitInline?: { readonly maxMs: number } | undefined;
    /**
     * The matcher timeout in ms, as `governedOptions` registers it. The inline wait ends `redeemMarginMs` before
     * it, counted from the start of the hook. Default `DEFAULT_HOOK_TIMEOUT_SECONDS`.
     */
    readonly hookTimeoutMs?: number | undefined;
  } = {}
): HookCallback {
  const hook: HookCallback = async (input, _toolUseID, { signal }) => {
    const startedAt = Date.now();
    // The adapter registers this hook for `PreToolUse` only. Anything else is a wiring fault: throwing lets
    // `onFailure: 'block'` stop the call rather than answering for an event it was not built for.
    if (input.hook_event_name !== 'PreToolUse') {
      throw new GovernanceError(
        'invalid_option',
        `The decide hook was called for ${input.hook_event_name}, not PreToolUse.`
      );
    }

    let toolRef: string | undefined;
    try {
      toolRef = resolveToolRef(config.toolRefs, input.tool_name);
    } catch (error) {
      // A mapper that throws is the caller's bug, not an unmapped tool: say so to the operator and the model.
      governance.report(
        new GovernanceError(
          'tool_refs_failed',
          `The toolRefs function threw for the tool ${JSON.stringify(input.tool_name)}: ${messageOf(error)}`,
          { cause: error }
        )
      );
      return deny(
        'tool_refs_failed',
        `The toolRefs function threw for the tool ${JSON.stringify(input.tool_name)}.`
      );
    }
    if (toolRef === undefined) {
      return deny(
        'unmapped_tool',
        `No tool_ref is mapped for the tool ${JSON.stringify(input.tool_name)}.`
      );
    }

    // The deployment digests `arguments` as canonical JSON: arguments that are not an object, or that hold a
    // value JSON cannot carry, have no digest to compare, so the call is not decided.
    const args = input.tool_input;
    if (!isPlainObject(args)) {
      return deny('invalid_tool_input', `The arguments of ${toolRef} are not a JSON object.`);
    }
    let digest: string;
    try {
      digest = await argDigest(args as JsonValue);
    } catch (error) {
      const why = error instanceof DigestError ? ` (${error.code})` : '';
      return deny('invalid_tool_input', `The arguments of ${toolRef} cannot be digested${why}.`);
    }

    // Every call is sent as `headless`, a subagent's included. The SDK says a call from within a subagent
    // carries `agent_id` (sdk.d.ts BaseHookInput), which the channel does not use: it only goes into the
    // continuation's correlation.
    const request: DecisionRequest = {
      action: { tool_ref: toolRef, arguments: args },
      context: { invocation_channel: 'headless', call_id: input.tool_use_id },
      continuation: continuationOf({
        sessionId: input.session_id,
        toolUseId: input.tool_use_id,
        agentId: input.agent_id,
      }),
    };
    let decision: Decision;
    try {
      const answered = await untilAborted(governance.api.decide(request), signal);
      if (answered === 'aborted') {
        return deny(
          'aborted',
          `The decision for ${toolRef} was not answered before the hook was aborted.`
        );
      }
      if (!answered.ok) {
        const { status, code } = answered.problem;
        const said = `POST /v1/decisions for ${toolRef} answered ${String(status)} ${code}.`;
        if (isTransient(answered)) return deny('unreachable', said);
        // The two answers the continuation adds: an open approval of this call already holds another
        // continuation (409), or the deployment keeps no approvals to hold one (422). Neither opens an approval.
        if (status === 409 && code === 'continuation_conflict') {
          // Contract rev 20: the 409 names the open approval when the deployment lists the feature
          // `continuations.conflict_approval_id` and the caller may read it. That is the model's retry of a call
          // denied for approval (a new `tool_use_id`, so another continuation): settle it by the approval's state.
          const { approvalId } = answered.problem;
          if (approvalId === undefined || !isCarriableApprovalId(approvalId)) {
            return deny('continuation_conflict', said);
          }
          const settled = await settleRetry(
            governance,
            {
              approvalId,
              toolRef,
              digest,
              arguments: args,
              sessionId: input.session_id,
              toolUseId: input.tool_use_id,
              agentId: input.agent_id,
            },
            said,
            signal
          );
          if (!settled.ok) return settled.output;
          // No decision of its own: the approval consumed is the call's authority, recorded as a step_up with its
          // approval id and the policy the approval names (settleRetry read it); the approval was enforced.
          governance.remember(input.tool_use_id, {
            toolRef,
            policy: settled.policy,
            enforced: true,
            approvalId,
          });
          return allow();
        }
        if (status === 422 && code === 'continuation_unsupported') {
          return deny('continuation_unsupported', said);
        }
        // 400 invalid_continuation: the deployment does not serve the pull delivery every decide carries (a
        // deployment before rev 17 answers every decide this way, or 400 without this type).
        if (status === 400 && code === 'invalid_continuation') {
          return deny(
            'continuation_refused',
            `${said} The deployment refused the continuation (kind claude_agent_sdk, delivery pull) that every decision carries: it needs a deployment that serves the pull delivery (spec rev 17 or later; see capabilities continuation_deliveries and continuation_kinds).`
          );
        }
        return deny('api_error', said);
      }
      // A 200 whose body carries no decision object (`data: null`, a list, a string) is the deployment's fault:
      // deny rather than read fields off it.
      const data: unknown = answered.data;
      if (!isPlainObject(data)) {
        return deny(
          'api_error',
          `POST /v1/decisions for ${toolRef} answered without a decision object.`
        );
      }
      decision = answered.data;
    } catch (error) {
      return failureDenial(error, 'POST /v1/decisions');
    }

    if (decision.action_digest !== digest) {
      return deny(
        'digest_mismatch',
        `Governance digested different arguments than were sent for ${toolRef}.`
      );
    }

    // The record hook links the call's outcome to this decision by `tool_use_id`, and to the approval the call
    // consumed (`approvalId`, a `step_up` redeemed inside the inline wait).
    const allowCall = (approvalId?: string): HookJSONOutput => {
      // A `policy: null` is not the policy object or its absence the contract allows: the deployment's fault.
      if ((decision.policy as unknown) === null) {
        return deny(
          'api_error',
          `POST /v1/decisions for ${toolRef} answered an allow with policy null.`
        );
      }
      governance.remember(input.tool_use_id, {
        toolRef,
        policy:
          decision.policy === undefined
            ? undefined
            : { id: decision.policy.id, version: decision.policy.version },
        enforced: decision.enforced,
        ...(approvalId === undefined ? {} : { approvalId }),
      });
      return allow();
    };

    // A `policy: null` is not the policy object or its absence the contract allows: the deployment's fault.
    // It is refused before the switch, so a `step_up` is not redeemed (its approval consumed) and then denied.
    if (
      (decision.decision === 'allow' || decision.decision === 'step_up') &&
      (decision.policy as unknown) === null
    ) {
      return deny(
        'api_error',
        `POST /v1/decisions for ${toolRef} answered ${decision.decision} with policy null.`
      );
    }

    switch (decision.decision) {
      case 'allow':
        // An approval handle on an allow means the deployment admits the call by an approval it holds and
        // executes the tool itself. Claude Code runs a built-in or MCP tool locally after an allow, and
        // nothing here consumes that approval, so the call is refused.
        if (decision.approval !== undefined) {
          return deny(
            'not_locally_executable',
            `${toolRef} is admitted by an approval this process does not consume.`
          );
        }
        return allowCall();
      case 'deny': {
        const code =
          decision.reason !== undefined && CODE_PATTERN.test(decision.reason)
            ? decision.reason
            : 'denied';
        return deny(code, `Governance denied ${toolRef}.`);
      }
      case 'step_up': {
        // The answer is the opened approval (the request carried the continuation). Retry mode: the call is
        // denied carrying the approval id, unless `waitInline` is set and the approval is approved inside the
        // wait, which redeems it (verify, correlation, replay guard, consume) before the call is allowed.
        const hookTimeoutMs = config.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_SECONDS * 1000;
        const paused = await pauseCall(
          governance,
          {
            toolRef,
            digest,
            arguments: args,
            sessionId: input.session_id,
            toolUseId: input.tool_use_id,
            agentId: input.agent_id,
            approval: decision.approval,
          },
          {
            waitInline: config.waitInline,
            waitUntil: startedAt + hookTimeoutMs - redeemMarginMs(hookTimeoutMs),
          },
          signal
        );
        return paused.allow ? allowCall(paused.approvalId) : paused.output;
      }
      default:
        return deny(
          'unknown_decision',
          `Governance answered a decision this adapter does not act on (${decision.decision}).`
        );
    }
  };
  decideHooks.set(hook, governance);
  return hook;
}

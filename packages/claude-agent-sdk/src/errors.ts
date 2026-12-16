/**
 * The adapter's typed failures. Most are refusals thrown by `createGovernance` and `governedOptions` at
 * construction; the two principal codes are thrown inside a request and become a denial of the tool call;
 * `plugin_double_gate`, `tool_refs_failed` and `arguments_changed` are reported to `onError`, not thrown (the
 * last two also become a denial of the tool call); `consume_unknown` and `withdraw_failed` are reported to `onError`,
 * not thrown, and also become a denial; `record_failed` and `ran_ungated` are reported to
 * `onRecordFailure` (or, without one, to `onError`), not thrown. `ungated_options`, `api_error`, `not_owner` and
 * `resume_failed` come from the resume side (`resumeApproval`, `waitAndResume`, `runResumer`), which throws them
 * or hands them to the worker's `onError`.
 */
export type GovernanceErrorCode =
  /**
   * An option the adapter does not accept (a `pause` other than `'retry'`, a bad `toolRefs`, a bad timeout,
   * `permissionPromptToolName`, a non-empty `toolAliases`, a
   * `disableSkillShellExecution` other than `true`, `expectedPrincipal` together with `client`).
   */
  | 'invalid_option'
  /**
   * `options.hooks`, `options.settings`, `options.managedSettings` or a loaded settings file holds a `PreToolUse`
   * hook the adapter did not build or a `PermissionRequest` hook, or one of them enables, or `options.plugins`
   * lists, a plugin other than noblecloak, whose hooks the adapter cannot read; or an entry of `options.agents`, or a Markdown file
   * in a config tree (`commands`, `agents`, `skills`, `workflows`, `routines`, `output-styles`) a widened
   * `settingSources` loads (`user`: the config folder; `project`: the `.claude` folder of the project root, `cwd`,
   * their parents up to the repository root or home folder, and `additionalDirectories`), declares hooks of any
   * event in its frontmatter.
   */
  | 'foreign_hook'
  /**
   * A setting sets `disableAllHooks` or `allowManagedHooksOnly`. The SDK documents that the first switches off
   * settings-file and plugin hooks, not callback hooks such as the gate, and that it binds as the second, which
   * blocks non-managed hooks; the adapter refuses both all the same, as a policy, until a live session has shown
   * the gate keeps running.
   */
  | 'hooks_disabled'
  /**
   * `options.settings` is a path, a loaded settings file is unreadable or not valid JSON, a config tree
   * folder or Markdown file cannot be read, or `extraArgs`/`executableArgs` carry a flag that loads settings,
   * plugins, agents, directories, a permission prompt tool or another transport (`settings`, `setting-sources`,
   * `plugin-dir`, `plugin-dir-no-mcp`, `sdk-url`, `project-config-root`, `agents`, `add-dir`, `managed-settings`,
   * `permission-prompt-tool`, `safe-mode`), or the session's environment (`options.env`, else `process.env`)
   * sets `CLAUDE_CODE_MANAGED_SETTINGS_PATH`, `CLAUDE_CODE_PLUGIN_DIRS`, `CLAUDE_CODE_SAFE_MODE`,
   * `CLAUDE_CODE_DISABLE_HOOK_FORWARDING`, `CLAUDE_CODE_PERSONAL_HOOKS_OFF`, `CLAUDE_CODE_REPOSITORY_HOOKS_IN_CHECKOUT` or `CLAUDE_CODE_WAIT_FOR_MANAGED_PLUGINS`: the adapter cannot tell what
   * hooks or plugins it holds, or whether the gate runs.
   */
  | 'settings_unverifiable'
  /** The noblecloak plugin is loaded in this session, so two gates would decide and audit every call. */
  | 'plugin_loaded'
  /** A warning, not a refusal: the noblecloak plugin is loaded and the caller passed `allowPluginDoubleGate: true`. */
  | 'plugin_double_gate'
  /** The caller's `toolRefs` function threw for a tool call; the call is denied and the error, with its cause, is reported. */
  | 'tool_refs_failed'
  /** The caller's `canUseTool` allowed a call with arguments other than the ones governance decided; the call is denied and this is reported. */
  | 'arguments_changed'
  /** `expectedPrincipal` is set and the principal this process runs as is a different one. */
  | 'principal_mismatch'
  /** `expectedPrincipal` is set and the principal this process runs as could not be learned. */
  | 'principal_unavailable'
  /**
   * The outcome record of a tool call that ran could not be written (refused, unreachable, aborted, or past the
   * record hook's deadline). Reported to `onRecordFailure`, not thrown; the hook answers with the withhold of the
   * call's result.
   */
  | 'record_failed'
  /**
   * An outcome (`PostToolUse` or `PostToolUseFailure`) arrived for a `tool_use_id` this process holds no allow
   * decision for, and that is not a repeat of a call recorded recently: the tool ran without passing this gate,
   * or its remembered decision was dropped (a restart, or the oldest of 10000 evicted). Detected after the
   * fact and fatal: the hook appends a record with `degraded.reason` `ran_ungated` (when the tool_ref resolves),
   * withholds the result, stops the session (`continue: false`) and reports it to `onRecordFailure` (or
   * `onError`), not thrown.
   */
  | 'ran_ungated'
  /**
   * `/consume` of an approved call did not answer (unreachable, a 5xx or 408, or the hook was aborted while it
   * ran) or answered 200 with something other than this approval's consumption for this tool and digest (the
   * denial is then `consume_mismatch`), so whether the approval is spent is unknown. The call is denied and this process does not try that approval
   * again. A request that never left (the principal check refused the token, or `getToken` threw) and a 429
   * are not this: nothing was consumed, and the next identical call tries the approval again. Reported to
   * `onError`, not thrown.
   */
  | 'consume_unknown'
  /**
   * The hook opened an approval for a tool the deployment executes, and withdrawing it failed (the deployment
   * was unreachable, refused the withdraw, or the hook was aborted first), so the approval may still be open.
   * The call is denied with the approval id and this is reported to `onError`, not thrown.
   */
  | 'withdraw_failed'
  /**
   * `makeOptions` of `resumeApproval` or `runResumer` returned options whose gate is not `governedOptions` output
   * over the worker's governance: the decide hook is missing, built over another governance, or not the only
   * `PreToolUse` hook, or a `PermissionRequest` hook, a `permissionPromptToolName` or an unwrapped `canUseTool` is
   * set, the decide or record matcher is not the object `governedOptions` built (a copy, another `onFailure` or
   * timeout, the record hook missing from `PostToolUse` or `PostToolUseFailure`), `settingSources` is not an array
   * or `settings.disableSkillShellExecution` is not `true`, or the options hold something `governedOptions` itself
   * refuses (a foreign hook in `settings` or a loaded settings file, a plugin other than noblecloak, the noblecloak
   * plugin without `allowPluginDoubleGate`, a setting that turns hooks off, settings it cannot read). The resumed session would not be gated as the denied one was. Thrown by `resumeApproval`; the session is
   * not started.
   */
  | 'ungated_options'
  /**
   * The deployment answered a `/v1` call of the resume side with a refusal or a failure: reading an approval,
   * waiting on it, listing approvals, the capabilities read at start-up. Thrown; a worker looks again at the
   * approval later.
   */
  | 'api_error'
  /**
   * The approval is listed as this principal's own, and the deployment refuses it (a 403 on it) or shows no
   * continuation on it, which only the principal that created it sees: the worker runs as another principal than
   * the one that created its approvals. Before anything succeeded, `runResumer` stops on it.
   */
  | 'not_owner'
  /**
   * The resumed session failed: `query` threw or ended without a result (the approval's state is then not known),
   * or `makeOptions`, `retryPrompt` or the session lookup threw before the session started. The worker does not
   * try that approval again.
   */
  | 'resume_failed';

/** A typed adapter failure. `code` is the stable part; the message is for people. */
export class GovernanceError extends Error {
  readonly code: GovernanceErrorCode;

  constructor(code: GovernanceErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'GovernanceError';
    this.code = code;
  }
}

/** The message of any thrown value. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

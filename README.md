# @noblecloak/claude-agent-sdk

NobleCloak governance for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript)
(TypeScript). The adapter will put an agent's tool calls under a NobleCloak deployment's policy through a
`PreToolUse` hook.

**Status:** early. The package has the decide hook and the options builder: `createGovernance` and
`governedOptions` put every tool call behind a `PreToolUse` hook that asks `/v1/decisions` and denies unless the
deployment allows. Every decide request carries a `claude_agent_sdk` continuation (pull, `mode: 'retry'`), so a
call that needs approval opens its approval in the same answer: the hook denies the call with the code
`approval_required` and the approval id in the reason (`[approval_id=<id>]`, read back by `approvalIdOf`), and
`withdrawApproval` withdraws an open one. With `waitInline: { maxMs }` the hook first waits on the approval for up
to `maxMs`; an approval approved in that time is verified (signature, tool, arguments, session and call),
guarded against replay and consumed before the call is allowed, and any other outcome, a `/consume` whose result
is unknown included, is a denial. The adapter never answers `defer`. `governedOptions`
also registers a record hook on `PostToolUse` and `PostToolUseFailure`: it appends the outcome of each allowed
call to `/v1/records` (retried with one Idempotency-Key, until a deadline under the hook timeout), and when the
record cannot be written it withholds the tool's result from the model and calls `onRecordFailure`. A caller's own `PostToolUse` hook that rewrites the output can override that withhold (the SDK runs an event's hooks in parallel, last write wins). Claude Code also refuses output rewrites for some tool classes, depending on the session; for those the model reads the result even when the record failed, and only `onRecordFailure` reports it. `resumeApproval`, `waitAndResume` and `runResumer` resume the session of an approved approval with a prompt that asks the model to make the call again (see "The worker" below). It is tested against `@anthropic-ai/claude-agent-sdk` 0.3.346
(peer range `>=0.3.317 <0.4.0`). Licensed under Apache-2.0 (`LICENSE`, `NOTICE`).

## Things to know

- Every decide request carries a `claude_agent_sdk` continuation with `delivery: 'pull'`. A deployment before spec
  rev 17, or one that does not serve the pull delivery, refuses it with 400, so every tool call is denied with
  `api_error`. When the 400 is the `invalid_continuation` problem the denial is `continuation_refused` and says
  so; a 400 of another type stays `api_error`. A deployment that keeps no approvals answers 422 (`continuation_unsupported`).
  Check `continuation_deliveries` and `continuation_kinds` on `/v1/capabilities` before pointing the adapter at a deployment.

- **Retrying an approved call.** A call denied `approval_required` is run by the model making it again once the
  approval is approved. The retry carries a new `tool_use_id`, so `/v1/decisions` answers 409
  `continuation_conflict`; from contract rev 20 that 409 names the open approval (`approval_id`) when the
  deployment lists the feature `continuations.conflict_approval_id` and the caller may read the approval. The hook
  then reads the approval: `pending` is denied `approval_pending` (with the handle), `approved` is redeemed
  (verified, guarded against replay, consumed) and the call runs, `rejected`, `expired`, `withdrawn` and `consumed`
  are denied with the code of that state (`approval_rejected`, `approval_expired`, `approval_withdrawn`,
  `approval_consumed`, with the handle), and an approval that cannot be read is denied `continuation_conflict`
  (`unreachable` when the read fails transiently). A retry needs that feature: a 409 that names no approval is denied
  `continuation_conflict`, as before. Only a call whose arguments are identical to the approved ones runs: a retry
  with other arguments is another identity and opens a new approval (`approval_required`, with the new handle).
  This redemption does not need `waitInline`. The worker below is what makes the model retry once the approval is approved.
- **One approval, one session.** Approvals are found by principal, not by session, so two sessions running as the
  same principal that make the same call share one approval. A retry redeems it only for the session (and agent)
  that opened it: the other is denied `approval_other_session` and nothing is consumed, so the approval stays
  available to the session it belongs to. The inline wait still requires the same `tool_use_id` too.
- **Denial codes added with the retry:** `approval_pending` (the approval named by a retry is still pending) and
  `approval_other_session` (another session or agent holds an approval for this exact call). Both are in
  `DenialCode`, and `denialCodeOf` reads them.
- **Retry mode only; the adapter never answers `defer`.** Claude Code can park a call (`defer`) and run it when
  the session is resumed, but the spike found that a resume without a prompt replays the parked call before the
  SDK's `initialize` request, the only path the SDK's callback hooks take to the CLI, has been read: the callback
  `PreToolUse` hook is sometimes skipped and the call runs ungated (holding `initialize` back 800 ms skipped it
  8 times in 8). A client cannot close that window, so v1 denies the call and has the model retry it. `pause` accepts
  only `'retry'`; `'defer'` and `'auto'` are refused.
- **A retry runs only with the arguments that were approved.** The model's retry is decided like any call, and
  the approval it joins is the one for the same tool and the same arguments. A retry with other arguments is
  another identity: it opens a new approval, and the approved one stays approved and unused (the worker reports it
  `not_retried`). An approval a person approved for one call never covers another.
- **A retry needs a deployment that lists `continuations.conflict_approval_id` (contract rev 20).** Without it a
  retry's 409 names no approval, so the retry is denied `continuation_conflict` and the approved call does not
  run. Check that `/v1/capabilities` lists the feature before pointing the adapter at a deployment.
- **An approval opened inside a subagent is `unresumable`.** The worker cannot address a subagent in a resumed
  session, and the hook denies a retry from another agent (`approval_other_session`), so the worker appends an
  unresumable record for the approval (outcome `unresumable`, reason `subagent`) and starts nothing. Do the work
  that needs approval in the main agent.
- **An approval belongs to the session and agent that opened it.** Two sessions of one principal that make the
  same call share one approval, but only the session that opened it can redeem it (`approval_other_session`); the
  other session's call is denied, nothing is consumed, and the first session's worker can still redeem it.
- **The worker's principal check is a last-token compare, not a check of every token.** `expectedPrincipal`
  compares the `sub` of the last token used (at start-up, after each page of the listing, each stream reopen and
  each approval handled); requests made during a resumed session go out unchecked. Set `expectedPrincipal` on
  `createGovernance` too to refuse a wrong token before any request carries it.
- **Built-in tools are not verified again where they run.** The gate is the `PreToolUse` hook. Once it allows a
  call, Claude Code runs the built-in or MCP tool itself and nothing checks the approval again where the tool runs;
  the adapter has no execution-side check in this release.
- **The hook has a timeout: 60 seconds by default** (`hookTimeoutSeconds`, at most 3600). A hook that throws,
  returns invalid output or does not answer in time blocks the call (the matcher is registered with `onFailure:
'block'`; for a timeout Claude Code blocks the call whatever that says, and tells the model the hook did not
  respond). `waitInline: { maxMs }` makes the hook wait on a pending approval inside that time: it must be positive
  and at most the timeout less a margin for redeeming (a tenth of it, at most 10 s), or `governedOptions` throws
  `invalid_option`. A retry's redemption does not need it.
- **`settingSources` is `[]` unless you widen it,** so the user, project and local settings, and the plugins they
  enable, stay out of the session. A session that loads the NobleCloak Claude Code plugin (through
  `settingSources`, `settings` or `plugins`) is refused with `plugin_loaded`, because both gates would decide
  every call; `allowPluginDoubleGate: true` lets it start and reports `plugin_double_gate` to `onError`.
  `governedOptions` also sets `disableSkillShellExecution`, so the inline shell commands of skills and custom
  commands, which `PreToolUse` does not decide, do not run.
- **Do not call `Query.applyFlagSettings()` on a governed query.** `governedOptions` checks the options when it
  builds them; `applyFlagSettings()` changes a running session's settings after that, past those checks.
- **Machine-managed settings are not inspected.** Settings the machine itself manages (a `managed-settings.json`,
  MDM, server-managed settings, with `disableAllHooks` or `allowManagedHooksOnly`) are not read by the adapter. A
  machine that disables hooks disables the gate and the record hook with them, and the adapter does not notice.
- **`AskUserQuestion` cannot be answered through `canUseTool` under this gate.** An answer returned from
  `canUseTool` as `updatedInput` changes the call's arguments, and the guard denies that `arguments_changed`.
- **Do not run `waitInline` on approvals that a `runResumer` worker also handles.** The worker resumes any approved
  approval of its principal, including one whose session is still live and waiting in the hook, so the model can be
  prompted a second time. Use `waitInline` or the worker for a given set of approvals, not both.

### Denial codes

A denial reaches the model as `noblecloak:<code>: <text> The tool was not run.`; `denialCodeOf` reads the code and
`approvalIdOf` the handle. `DenialCode` also admits any string: a deployment's own `deny` reason is passed through
as the code when it is a lower-case identifier (`[a-z][a-z0-9_]{0,63}`), and the code is `denied` when it is not.

| Code                                                                               | When                                                                                                                       | What to do                                                                                                                                               |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approval_required`                                                                | The call needs approval and the approval is pending (or approved and not redeemed here).                                   | Nothing: the handle is in the reason; the worker resumes the session once it is approved.                                                                |
| `approval_pending`                                                                 | A retry named an approval that is still pending.                                                                           | Wait; the model retries when the worker resumes it.                                                                                                      |
| `approval_rejected`, `approval_expired`, `approval_withdrawn`, `approval_consumed` | The approval is in that state.                                                                                             | Ask again if the call is still wanted: a new call opens a new approval.                                                                                  |
| `approval_other_session`                                                           | Another session or agent holds an approval for this exact call.                                                            | Let the session that opened it redeem it, or make the call in that session.                                                                              |
| `approval_replayed`, `approval_unavailable`                                        | This process already acted on the approval; the deployment has no Resumption to give for it.                               | Read the approval in the deployment: it may already have been used.                                                                                      |
| `continuation_conflict`                                                            | A retry's 409 names no approval (no rev 20 feature), or the approval could not be read.                                    | Point the adapter at a deployment that lists `continuations.conflict_approval_id`.                                                                       |
| `continuation_refused`, `continuation_unsupported`                                 | The deployment does not serve the pull delivery (400); it keeps no approvals (422).                                        | Use a deployment at spec rev 17 or later that serves approvals; see the first bullet above.                                                              |
| `step_up_unsupported`                                                              | The decision needed approval and the deployment opened none.                                                               | Report it to the deployment's operator: the tool's policy cannot be routed.                                                                              |
| `resumption_invalid`, `tool_mismatch`, `correlation_mismatch`, `digest_mismatch`   | The approval's signed Resumption failed verification, or names another tool, session or arguments.                         | Do not retry the call as is; the approval was not for this call. `digest_mismatch` is also the deployment and the adapter digesting different arguments. |
| `consume_refused`, `consume_mismatch`, `consume_unknown`                           | The deployment refused `/consume`, answered 200 for something other than this approval and call, or the result is unknown. | The call was not run. The approval may be spent (`consume_mismatch`, `consume_unknown`): read it before asking again.                                    |
| `not_locally_executable`                                                           | The deployment admits the call by an approval it holds and runs the tool itself.                                           | This tool cannot be run by Claude Code; do not give it to the agent.                                                                                     |
| `unmapped_tool`, `tool_refs_failed`, `invalid_tool_input`                          | No `tool_ref` for the tool, a `toolRefs` function that threw, arguments that are not a JSON object or cannot be digested.  | Map the tool in `toolRefs`; fix the function or the arguments.                                                                                           |
| `unreachable`, `api_error`, `aborted`                                              | The deployment could not be reached or answered wrongly; the hook was aborted at its timeout.                              | Retry later; for `aborted`, raise `hookTimeoutSeconds` if the deployment is slow.                                                                        |
| `principal_mismatch`, `principal_unavailable`                                      | The token's `sub` is not `expectedPrincipal`, or cannot be read.                                                           | Run the process with the agent's own credential.                                                                                                         |
| `unknown_decision`, `denied`                                                       | The deployment answered a decision the adapter does not act on; or denied without a code.                                  | Read the policy in the deployment.                                                                                                                       |

## The worker

An approved approval runs nothing by itself: the model has to make the call again, and its session is idle. The
worker starts the session again and asks it to.

```ts
const outcome = await resumeApproval(approvalId, { governance, makeOptions: (sessionId) => governedOptions(...) });
const outcome2 = await waitAndResume(approvalId, { governance, makeOptions }); // long-polls until it leaves pending
const worker = await runResumer({ governance, makeOptions, expectedPrincipal, onResumed, onFatal, onReady });
```

- **What it starts.** `resumeApproval` reads the approval and acts only on an `approved` one whose continuation is
  `claude_agent_sdk`, `delivery: 'pull'`, `mode: 'retry'`. It calls `query` with `{ ...makeOptions(sessionId), resume:
sessionId, forkSession: false }` and a prompt stream that carries one user message and stays open until the
  `result` message. The default prompt asks the model to repeat the call that was denied, with the same arguments, and gives the
  approval id and the catalog `tool_ref` as identifiers (the model knows its tool by its Claude Code name, so
  `retryPrompt(approval)` can replace it with one that names it). The call then passes the decide hook, which redeems the approval.
- **`makeOptions` must return `governedOptions` output over the worker's governance** (or a spread of it): options
  whose gate is not that (no decide hook, a hook built over another governance, a second `PreToolUse` hook, a
  `PermissionRequest` hook, a `permissionPromptToolName`, or a `canUseTool` that `governedOptions` did not wrap) are
  refused with `ungated_options` before the session starts. So are options whose decide or record matcher is not
  the object `governedOptions` built (a copy, another `onFailure` or timeout, the record hook missing from
  `PostToolUse` or `PostToolUseFailure`), options without the `settingSources` array and
  `settings.disableSkillShellExecution: true` it sets, and options it would refuse itself (a foreign hook in
  `settings` or a loaded settings file, a plugin other than noblecloak, the noblecloak plugin without
  `allowPluginDoubleGate`, a setting that turns hooks off). Only the principal that created
  an approval reads its continuation, so the worker must run as that principal (`expectedPrincipal` checks it).
- **Outcomes.** After `result` the approval is read again: `consumed` is `resumed`; still `approved` is
  `not_retried` (the model did not make the identical call; the worker does not prompt again for that approval, and it
  stays approved); `pending` is `waiting`; `rejected`, `expired` and `withdrawn` are `closed`. A session whose
  `result` is an error (an error subtype such as `error_max_turns`, or `is_error`) that left the approval unredeemed
  throws `resume_failed` (the worker reports it to `onError`) instead of `not_retried`; after a redeemed approval it
  is reported and the outcome is still `resumed`. An
  approval that is not approved when `resumeApproval` reads it is `waiting` or `closed` and nothing starts. An
  aborted `signal` option, read once more right before the turn, answers `stopped`: nothing starts and the approval
  stays approved (`runResumer` passes its own, which is how `stop()` keeps a session from starting).
  `unresumable` (an unresumable record is appended for the approval): a call made in a subagent (a resumed session
  cannot address it, and the hook would deny a retry from another agent), a continuation that names no session, or a
  session the SDK does not find (`getSessionInfo`, in `options.cwd` and `options.sessionStore`; swept, or on another
  host).
- **One resume per session.** A process resumes a session at most once at a time. A second `resumeApproval` for a
  session that is running answers `busy` at once; it does not wait. The worker does not settle a `busy` approval: it
  reads it again when a session the worker was running ends, and at the next reconcile (the interval, or a
  reconnect of the stream). A session held by a resume outside the worker (your own `resumeApproval` call in the same
  process) is only seen again by a reconcile, so with `reconcileIntervalMs: 0` that approval waits for a reconnect. Two processes can still resume one session: run one resumer per principal.
- **`runResumer`** lists (`created_by=me`, `approved`) and streams the approvals this principal created,
  reconciles at start and every `reconcileIntervalMs` (the stream has no replay), and handles each approval once per
  process. It rejects at start-up on a principal other than `expectedPrincipal` and on `not_owner` (the deployment
  refuses an approval it lists as its own, or shows no continuation on it) before a session started or an approval
  was handled to an outcome (a rejection waits for the catch-up sessions already started to end); later the same
  failures stop it (`onFatal`, `failed`). One approval's failure is reported to `onError` and the loop goes on.
  The worker's `expectedPrincipal` compares the `sub` of the last token used, at start-up and after each page of the
  listing, each stream reopen and each approval handled: it does not check every token before it is sent (a
  deviation from "on every token"; requests made during a resumed session go out unchecked). To refuse
  a wrong token before any request carries it, set `expectedPrincipal` on `createGovernance` too.
  A resumed session is a model turn, so the sessions run in the background and in parallel (one per approval; the
  worker sets no cap): `runResumer` resolves once the listing is read and each approval's checks before its session
  are done, not when the sessions end, and `stop()` starts no further session (not one whose approval was still being read either) and waits for the ones running.
- **Needs a session the SDK can find.** The session transcript must be on the host the worker runs on, or in the
  `sessionStore` of the options. `waitAndResume` takes the approval id (an approval id is what a denial carries).
- **Codes added with the worker:** `ungated_options`, `api_error`, `not_owner` and `resume_failed`
  (`GovernanceErrorCode`), thrown by the worker functions or handed to `onError`.

## The example and the skill

`examples/claude-agent-sdk-approvals` runs the whole loop as separate processes (the agent, the worker, the
approver, a fake model and the mock deployment), driving the real SDK and Claude Code CLI with no Anthropic key; its
end-to-end tests run on the same processes. See its [README](examples/claude-agent-sdk-approvals/README.md).
`skills/claude-agent-sdk` is the skill that puts an existing Claude Agent SDK app under governance: it wraps the
app's options with `governedOptions`, adds the worker and proposes the tools and policies. Neither is published:
`bun run pack:all` packs only the adapter.

## What is here

| Path                                  | What it is                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/claude-agent-sdk`           | `@noblecloak/claude-agent-sdk`, the one publishable package.                                             |
| `examples/claude-agent-sdk-approvals` | A private example and its end-to-end tests: the real SDK and CLI against a fake model and the mock.      |
| `skills/claude-agent-sdk`             | The skill that governs an existing Claude Agent SDK app. Not a workspace package, not published.         |
| `scripts/`                            | Repository tooling: the private-dependency guard, the contract check, the pack helper, the policy tests. |
| `contract.json`                       | The record of the two contract packages the adapter is built against, from the public npm registry.      |

## The gate

```sh
bun install --frozen-lockfile
bun run gate     # format:check, lint, typecheck and test through turbo, then build
bun run guard    # no path or git dependency, no registry mapping, no token, Apache-2.0 everywhere
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the rules, the contract packages and CI.

## Contract packages

The adapter depends on `@noblecloak/client` and is tested against `@noblecloak/spec`. Both install from the
public npm registry (registry.npmjs.org): the repository maps no scope to another registry and needs no token.
`contract.json` names the pair and `scripts/contract.test.ts` keeps it the same everywhere it is named.

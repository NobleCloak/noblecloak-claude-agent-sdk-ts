# Claude Agent SDK, with approvals

A Claude Agent SDK agent whose refund tool needs a person's approval. The agent, the resumer worker and the
approver run as **separate node processes** against the spec package's mock deployment, and the model is a
scripted fake Messages API on localhost: no account, no credentials, no Anthropic key. The real Claude Agent SDK
and the Claude Code CLI it starts run for real; only the model and the deployment are fakes. The package is
private and is never published.

```sh
bun install
bun run build                                  # the adapter first, then this example (turbo orders them)
cd examples/claude-agent-sdk-approvals
bun run start                                  # node dist/bin/demo.js
```

The demo prints each process's output as it goes and ends with `refunds issued: 1; approval state: consumed`.

## What happens

1. The **agent** (`src/bin/agent.ts`) runs one prompt with `governedOptions` over its tools: the in-process
   `issue_refund` tool (an SDK MCP server named `billing`, which Claude Code knows as `mcp__billing__issue_refund`)
   and Claude Code's own `Bash`. The fake model asks for the refund. The decide hook asks the deployment, which says
   the call needs approval: the hook **denies** it with the approval's handle (`[approval_id=<id>]`), the model is
   told, and the session ends. The tool has not run.
2. The agent process exits. The session is in Claude Code's transcript, under the configuration directory
   (`CLAUDE_CONFIG_DIR`) and the working directory, which the agent and the worker share.
3. The **worker** (`src/bin/worker.ts`) is `runResumer`, with `makeOptions` building the same `governedOptions`.
   It runs as the agent's service principal (only the principal that created an approval can read its
   continuation) and waits for approvals.
4. The **approver** (`src/bin/approve.ts`) is a user principal, the person in the inbox: it approves the pending
   approval. Approvals never come from the agent's own principal.
5. The worker sees the approval is approved and **resumes the session** with the retry prompt, which asks the
   model to make the same call again. The model (scripted) does. The call passes the decide hook again, which now
   reads the approval, verifies it (signature, tool, arguments, session and call), guards it against replay and
   consumes it, and allows the call. The tool runs, **once**.

The fake model (`src/fake-model.ts`, run as `src/bin/model.ts`) answers `POST /v1/messages` with a scripted SSE
stream: one turn per request, each a tool call or a final text. It records every request, so a test can read what
the model was told (the denial reason, the retry prompt). The script of the demo is `DEMO_SCRIPT` in `src/demo.ts`.
The fake model answers a stream whatever the request asks, so every end-to-end case also checks, after it ran,
that each request the CLI made was `stream: true` and listed tools (`unstreamedRequests` in `test/support.ts`).
The in-process refund tool is not in that `tools` list (the CLI defers it behind its tool search); the scripted
model calls it by name directly, which a real model would first find through that search.

## The processes

| Process    | Entry                | Does                                                                            |
| ---------- | -------------------- | ------------------------------------------------------------------------------- |
| `mock`     | `nc-mock` (spec)     | The deployment: decisions, approvals, records, the stream the worker follows.   |
| `model`    | `src/bin/model.ts`   | The fake Messages API; `GET /_requests` returns what it was asked.              |
| `agent`    | `src/bin/agent.ts`   | One governed session; says `tool_denied` for each call that was refused.        |
| `worker`   | `src/bin/worker.ts`  | `runResumer`; with `NC_RESUME_APPROVAL=<id>` one `waitAndResume` of that id.    |
| `approver` | `src/bin/approve.ts` | Approves (or with `--deny` rejects) the pending approvals, or only those named. |
| `demo`     | `src/bin/demo.ts`    | Starts the others through `Stack` (`src/stack.ts`) and checks the outcome.      |

The environment variables of the agent and the worker are in `src/session.ts` (`configFromEnv`,
`governanceFromEnv`): the deployment (`NC_BASE_URL`, `NC_TOKEN`, `NC_EXPECTED_PRINCIPAL`), the session
(`NC_WORK_DIR`, `NC_REFUND_LOG`) and, for the tests, `NC_PERMISSION_MODE`, `NC_ALLOWED_TOOLS`, `NC_BREAK_HOOK` and
`NC_HOOK_TIMEOUT_SECONDS`. The CLI is pointed at the fake model with `ANTHROPIC_BASE_URL`, and given a key that
is not one (`sk-ant-fake-not-a-real-key`); `Stack` removes the variables that would hand it a real credential.

## The tests

`test/e2e.test.ts` runs the real SDK and CLI against the fake model and the mock, with the agent, the worker and
the approver as separate processes. `test/demo.test.ts` runs the demo. `bun run test` builds the entry points first
(`test/build.ts`). Run from this directory it rebuilds the adapter too, so a change to the adapter shows; under turbo
(`bun run test` or `bun run gate` at the root) turbo has already built the adapter, and the setup leaves it alone. CI runs them with no secrets. Each end-to-end case has a change to the adapter that turns
it red (the comment above the case names it):

| Case                                                                                        | A change that turns it red                                                              |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| denied, approved, resumed with the retry prompt, called again, redeemed: the tool runs once | `governedOptions` registers no `PreToolUse` matcher, or `record.ts` drops `approval_id` |
| the model retries with other arguments: a new approval, the tool does not run               | the decide request sends `amount: 25` whatever the call's amount (see below)            |
| rejected: the worker reports `closed`, the tool does not run                                | `resumeApproval` answers `waiting` for a rejected approval                              |
| a second session, same principal, same call: `approval_other_session`; the first redeems    | `redeem.ts` treats every session as the one that opened the approval                    |
| `bypassPermissions` with `allowedTools: ['Bash']` is still gated                            | `governedOptions` registers no `PreToolUse` matcher                                     |
| a turn with two tool calls: each is decided on its own                                      | the decide request sends `amount: 25` whatever the call's amount                        |
| a hook that throws blocks the tool                                                          | the matcher's `onFailure` is `'continue'`                                               |
| a hook that times out blocks the tool, after its own timeout                                | `governedOptions` ignores `hookTimeoutSeconds` (the call waits 60 s)                    |

The different-arguments case does not reach the retry or redeem path: a call with other arguments is another
identity at the deployment, so no 409 names the approved approval. What turns it red is the hook sending something
other than the call's own arguments (the hook's digest check then refuses the call with `digest_mismatch`), which
also turns the two-call case red. A change that sends the arguments of the approved call for every call is red in
every case, the happy path included, because the hook's digest check refuses the first call as well.

## What the example shows about the adapter

- Retry mode only: the adapter never answers `defer`; the model makes the call again once the approval is approved.
- A rejected approval is not resumed. `runResumer` lists and follows only approvals that are `approved`, so it
  never reports one that was rejected; `waitAndResume` (the worker's one-shot mode here) reads the outcome of one
  approval and answers `closed`.
- The two ways a call is held back: a denial (the model is told why and the handle) and a failed gate (a hook that
  throws or does not answer: Claude Code blocks the call and tells the model so).
- The tools are registered in the mock's catalog by `src/deployment.ts` as external tools, whose policy asks, with
  the setting that shows the call's arguments to approvers.

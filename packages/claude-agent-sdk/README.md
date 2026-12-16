# @noblecloak/claude-agent-sdk

NobleCloak governance for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript)
(TypeScript). `governedOptions` puts every tool call of an agent behind a `PreToolUse` hook that asks a NobleCloak
deployment's `/v1/decisions` and denies the call unless the deployment allows it. A call that needs a person's
approval is denied with the approval's id, and a worker resumes the session once the approval is approved.

## Install

```sh
npm install @noblecloak/claude-agent-sdk @anthropic-ai/claude-agent-sdk
```

`@anthropic-ai/claude-agent-sdk` is a peer dependency (`>=0.3.317 <0.4.0`; tested against 0.3.346). The package
depends on `@noblecloak/client`.

## Use

```ts
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createGovernance, governedOptions, runResumer } from '@noblecloak/claude-agent-sdk';

const governance = createGovernance({
  baseUrl: 'https://govern.example.com',
  getToken: () => process.env.NOBLECLOAK_TOKEN ?? '', // the agent's service principal
});

// The options of every session: the decide hook, a record hook, no filesystem settings.
const makeOptions = () =>
  governedOptions(
    governance,
    { cwd: '/work/agent' },
    { toolRefs: { Bash: 'ext:claude-code:bash' } } // which catalog tool each Claude Code tool name stands for
  );

for await (const message of query({ prompt: 'Refund order 1042.', options: makeOptions() })) {
  // ...
}

// In a long-lived process that runs as the same principal: resume a session when its approval is approved.
const worker = await runResumer({ governance, makeOptions: () => makeOptions() });
// later: await worker.stop();
```

A tool call is allowed only when the deployment answers `allow`. Every other outcome is a denial the model reads as
`noblecloak:<code>: ...`; `denialCodeOf` and `approvalIdOf` read the code and the approval handle.

## Things to know

The repository README lists what the adapter does and does not cover, the denial codes, and how the worker
behaves: <https://github.com/NobleCloak/noblecloak-claude-agent-sdk-ts#things-to-know>. Read it before putting an
agent in production.

## License

Apache-2.0.

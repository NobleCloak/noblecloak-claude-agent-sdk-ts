import type { HookInput, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { principalOfToken } from '../src/governance.js';
import { denialCodeOf, governedOptions } from '../src/index.js';
import type { GovernanceError } from '../src/index.js';
import { REFS, createHarness, hookOf, preToolUse, problem, run } from './harness.js';
import type { Harness } from './harness.js';

const decisionOf = (output: HookJSONOutput): string | undefined => {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  return specific !== undefined && 'permissionDecision' in specific
    ? specific.permissionDecision
    : undefined;
};

/** Answers a decision route with the mock's own answer, edited by `edit`. */
function rewrite(harness: Harness, edit: (data: Record<string, unknown>) => void): void {
  harness.intercept = async (request) => {
    if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
    const answered = await harness.mock.app.fetch(request);
    const body = (await answered.json()) as { data: Record<string, unknown> };
    edit(body.data);
    return new Response(JSON.stringify(body), {
      status: answered.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('the decide hook against the mock', () => {
  it('allows what the deployment allows, and sends the call as the decision request', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const output = await run(hook, preToolUse('Read', { file_path: '/a.txt' }));
    expect(decisionOf(output)).toBe('allow');
    expect(denialCodeOf(output)).toBeUndefined();
    const decisions = harness.requests.filter((r) => r.path === '/v1/decisions');
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.body).toEqual({
      action: { tool_ref: 'mcp:tracker:search', arguments: { file_path: '/a.txt' } },
      context: { invocation_channel: 'headless', call_id: 'toolu_01' },
      continuation: {
        kind: 'claude_agent_sdk',
        delivery: 'pull',
        correlation: { session_id: 'session-1', tool_use_id: 'toolu_01', mode: 'retry' },
      },
    });
  });

  it('denies what the deployment denies, with the deployment reason as the code', async () => {
    const harness = await createHarness();
    const output = await run(hookOf(harness.options()), preToolUse('Bash', { command: 'ls' }));
    expect(decisionOf(output)).toBe('deny');
    expect(denialCodeOf(output)).toBe('deny');
  });

  it('denies a tool the catalog does not know with the code unknown_tool, under the default tool refs', async () => {
    const harness = await createHarness();
    const hook = hookOf(governedOptions(harness.governance));
    const output = await run(hook, preToolUse('Bash', { command: 'ls' }));
    expect(denialCodeOf(output)).toBe('unknown_tool');
    expect(harness.requests.find((r) => r.path === '/v1/decisions')?.body).toMatchObject({
      action: { tool_ref: 'tool:claude-code:bash' },
    });
  });

  it('gates a subagent call (agent_id set) the same way', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const denied = await run(
      hook,
      preToolUse('Bash', { command: 'ls' }, { agent_id: 'agent-7', agent_type: 'general-purpose' })
    );
    expect(denialCodeOf(denied)).toBe('deny');
    const allowed = await run(
      hook,
      preToolUse('Read', { file_path: '/a' }, { agent_id: 'agent-7' })
    );
    expect(decisionOf(allowed)).toBe('allow');
    expect(harness.requests.filter((r) => r.path === '/v1/decisions')).toHaveLength(2);
  });

  it('is not moved by the permission mode: bypassPermissions still gets the deployment denial', async () => {
    const harness = await createHarness();
    const options = harness.options({
      permissionMode: 'bypassPermissions',
      allowedTools: ['Bash'],
    });
    const output = await run(
      hookOf(options),
      preToolUse('Bash', { command: 'rm -rf /' }, { permission_mode: 'bypassPermissions' })
    );
    expect(denialCodeOf(output)).toBe('deny');
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(options.allowedTools).toEqual(['Bash']);
  });

  it('never answers defer, whatever the deployment decides', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const seen = new Set<string | undefined>();
    for (const tool of ['Read', 'Bash', 'Write']) {
      seen.add(decisionOf(await run(hook, preToolUse(tool, {}))));
    }
    harness.intercept = undefined;
    rewrite(harness, (data) => {
      data.decision = 'defer';
    });
    seen.add(decisionOf(await run(hook, preToolUse('Read', {}))));
    expect([...seen].sort()).toEqual(['allow', 'deny']);
  });

  it('denies a decision it does not act on (unknown_decision)', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.decision = 'defer';
    });
    const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
    expect(denialCodeOf(output)).toBe('unknown_decision');
  });

  it('denies when the deployment digested other arguments than were sent', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.action_digest = '0'.repeat(64);
    });
    const output = await run(hookOf(harness.options()), preToolUse('Read', { file_path: '/a' }));
    expect(denialCodeOf(output)).toBe('digest_mismatch');
  });

  it('denies an allow that carries an approval handle, which no local call consumes', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.approval = {
        id: 'a1',
        state: 'approved',
        created: false,
        created_at: '2026-12-09T00:00:00Z',
        resume_token_will_issue: false,
      };
    });
    const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
    expect(denialCodeOf(output)).toBe('not_locally_executable');
  });

  it('denies an allow whose approval is null: only an absent approval is a plain allow', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.approval = null;
    });
    const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
    expect(denialCodeOf(output)).toBe('not_locally_executable');
  });

  it('answers each allow with an output of its own, so a caller that edits one changes no other', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const first = await run(hook, preToolUse('Read', {}));
    const second = await run(hook, preToolUse('Read', {}));
    expect(decisionOf(first)).toBe('allow');
    expect(second).not.toBe(first);
    if ('hookSpecificOutput' in first) {
      Object.assign(first.hookSpecificOutput, { permissionDecision: 'deny' });
    }
    expect(decisionOf(await run(hook, preToolUse('Read', {})))).toBe('allow');
  });

  it.each([
    ['a deny reason that is not a plain code', 'Not Granted!', 'denied'],
    ['a deny with no reason', undefined, 'denied'],
  ])('keeps the code of a denial stable for %s', async (_name, reason, code) => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.decision = 'deny';
      if (reason === undefined) delete data.reason;
      else data.reason = reason;
    });
    const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
    expect(denialCodeOf(output)).toBe(code);
  });

  describe('fails closed', () => {
    it('on a 5xx (unreachable)', async () => {
      const harness = await createHarness();
      harness.intercept = () => problem(503, 'unavailable');
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(decisionOf(output)).toBe('deny');
      expect(denialCodeOf(output)).toBe('unreachable');
    });

    it('on a 429 (unreachable) and a 4xx refusal (api_error)', async () => {
      const harness = await createHarness();
      const hook = hookOf(harness.options());
      harness.intercept = () => problem(429, 'rate_limited');
      expect(denialCodeOf(await run(hook, preToolUse('Read', {})))).toBe('unreachable');
      harness.intercept = () => problem(403, 'forbidden');
      expect(denialCodeOf(await run(hook, preToolUse('Read', {})))).toBe('api_error');
    });

    it.each([
      ['null', null],
      ['a list', []],
      ['a string', 'allow'],
    ])('on a 200 whose data is %s (api_error), without throwing', async (_name, data) => {
      const harness = await createHarness();
      harness.intercept = () =>
        new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const output = await run(hookOf(harness.options()), preToolUse('Read', { a: 1 }));
      expect(denialCodeOf(output)).toBe('api_error');
    });

    it('when the request itself fails', async () => {
      const harness = await createHarness();
      harness.intercept = () => {
        throw new TypeError('fetch failed');
      };
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(denialCodeOf(output)).toBe('unreachable');
    });

    it('when the token cannot be obtained', async () => {
      const harness = await createHarness({
        getToken: () => {
          throw new Error('no token');
        },
      });
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(denialCodeOf(output)).toBe('unreachable');
      expect(harness.requests).toHaveLength(0);
    });

    it('when the SDK has already aborted the hook (sends nothing)', async () => {
      const harness = await createHarness();
      const controller = new AbortController();
      controller.abort();
      const output = await run(
        hookOf(harness.options()),
        preToolUse('Read', {}),
        controller.signal
      );
      expect(denialCodeOf(output)).toBe('aborted');
      expect(harness.requests).toHaveLength(0);
    });

    it('when the SDK aborts the hook while /v1 has not answered', async () => {
      const harness = await createHarness();
      let release: () => void = () => undefined;
      harness.intercept = () =>
        new Promise<Response>((resolve) => {
          release = () => {
            resolve(problem(503, 'unavailable'));
          };
        });
      const controller = new AbortController();
      const pending = run(hookOf(harness.options()), preToolUse('Read', {}), controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();
      expect(denialCodeOf(await pending)).toBe('aborted');
      // The abandoned request settles afterwards without an unhandled rejection.
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    it('for a tool no tool_ref is mapped for (unmapped_tool), without asking /v1', async () => {
      const harness = await createHarness();
      const strict = hookOf(
        harness.options({}, { toolRefs: (name) => (name === 'Read' ? REFS.Read : undefined) })
      );
      expect(denialCodeOf(await run(strict, preToolUse('Bash', {})))).toBe('unmapped_tool');
      expect(harness.requests).toHaveLength(0);
      expect(decisionOf(await run(strict, preToolUse('Read', {})))).toBe('allow');
    });

    it('for an empty tool name', async () => {
      const harness = await createHarness();
      expect(denialCodeOf(await run(hookOf(harness.options()), preToolUse('', {})))).toBe(
        'unmapped_tool'
      );
    });

    it('for a tool_refs function that throws (tool_refs_failed), reporting the error with its cause', async () => {
      const harness = await createHarness();
      const reported: GovernanceError[] = [];
      const cause = new Error('boom');
      const throwing = hookOf(
        governedOptions(
          harness.anotherGovernance({ onError: (error) => reported.push(error) }),
          {},
          {
            toolRefs: () => {
              throw cause;
            },
          }
        )
      );
      const output = await run(throwing, preToolUse('Read', {}));
      expect(denialCodeOf(output)).toBe('tool_refs_failed');
      expect(harness.requests).toHaveLength(0);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.code).toBe('tool_refs_failed');
      expect(reported[0]?.message).toContain('boom');
      expect(reported[0]?.cause).toBe(cause);
    });

    it.each([
      ['an array', [1, 2]],
      ['a string', 'ls'],
      ['null', null],
      ['undefined', undefined],
      ['a value JSON cannot carry', { n: 10n }],
    ])('for tool input that is %s (invalid_tool_input), without asking /v1', async (_n, input) => {
      const harness = await createHarness();
      const output = await run(hookOf(harness.options()), preToolUse('Read', input));
      expect(denialCodeOf(output)).toBe('invalid_tool_input');
      expect(harness.requests).toHaveLength(0);
    });

    it('throws for an event it was not built for, so onFailure block stops the call', async () => {
      const harness = await createHarness();
      const event = { ...preToolUse('Read', {}), hook_event_name: 'PostToolUse' };
      const input = event as unknown as HookInput;
      await expect(run(hookOf(harness.options()), input)).rejects.toThrow(/PostToolUse/);
    });
  });

  describe('expectedPrincipal', () => {
    it('allows when the token names the expected principal', async () => {
      const probe = await createHarness();
      const sub = principalOfToken(probe.tokens.creator);
      if (sub === undefined) throw new Error('the mock token has no sub');
      const harness = await createHarness({ expectedPrincipal: sub });
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(decisionOf(output)).toBe('allow');
    });

    it('denies with principal_mismatch, sending nothing, when the token names another', async () => {
      const harness = await createHarness({ expectedPrincipal: 'someone-else' });
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(denialCodeOf(output)).toBe('principal_mismatch');
      expect(harness.requests).toHaveLength(0);
    });

    it('denies with principal_unavailable when the token carries no readable sub', async () => {
      const harness = await createHarness({
        expectedPrincipal: 'p1',
        getToken: () => 'not-a-jwt',
      });
      const output = await run(hookOf(harness.options()), preToolUse('Read', {}));
      expect(denialCodeOf(output)).toBe('principal_unavailable');
      expect(harness.requests).toHaveLength(0);
    });
  });
});

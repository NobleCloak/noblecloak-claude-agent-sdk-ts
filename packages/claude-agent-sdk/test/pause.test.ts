import { describe, expect, it } from 'vitest';

import { principalOfToken } from '../src/governance.js';
import { approvalIdOf, denialCodeOf, governedOptions, withdrawApproval } from '../src/index.js';
import type { GovernanceError } from '../src/index.js';
import {
  REFS,
  createHarness,
  hookOf,
  openApprovals,
  preToolUse,
  problem,
  resolveApproval,
  run,
} from './harness.js';
import type { Harness } from './harness.js';
import { sleep } from './stand-in.js';

const SEND = { to: 'a@example.com' };

describe('the continuation every decide request carries', () => {
  it('is {claude_agent_sdk, pull, correlation with mode retry} on an allow, a deny and a step_up', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    await run(hook, preToolUse('Read', {}, { tool_use_id: 'toolu_allow' }));
    await run(hook, preToolUse('Bash', {}, { tool_use_id: 'toolu_deny' }));
    await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_ask' }));
    const sent = harness.requests.filter((r) => r.path === '/v1/decisions');
    expect(sent.map((r) => (r.body as { continuation: unknown }).continuation)).toEqual(
      ['toolu_allow', 'toolu_deny', 'toolu_ask'].map((id) => ({
        kind: 'claude_agent_sdk',
        delivery: 'pull',
        correlation: { session_id: 'session-1', tool_use_id: id, mode: 'retry' },
      }))
    );
  });

  it('names the subagent in the correlation, and the main agent by leaving agent_id out', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    await run(hook, preToolUse('Read', {}));
    await run(hook, preToolUse('Read', {}, { agent_id: 'agent-7' }));
    const correlations = harness.requests
      .filter((r) => r.path === '/v1/decisions')
      .map((r) => (r.body as { continuation: { correlation: object } }).continuation.correlation);
    expect(correlations[0]).not.toHaveProperty('agent_id');
    expect(correlations[1]).toMatchObject({ agent_id: 'agent-7', mode: 'retry' });
  });
});

describe('a call that needs approval', () => {
  it('is denied with the id of the approval the step_up answer opened, and the deployment holds the continuation', async () => {
    const harness = await createHarness();
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(harness.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /v1/decisions']);
    const open = await openApprovals(harness);
    expect(open).toHaveLength(1);
    const id = approvalIdOf(output);
    expect(id).toBe(open[0]?.id);
    const stored = await harness.governance.api.getApproval(id ?? '');
    expect(stored.ok && stored.data.continuation).toEqual({
      kind: 'claude_agent_sdk',
      delivery: 'pull',
      correlation: { session_id: 'session-1', tool_use_id: 'toolu_01', mode: 'retry' },
    });
  });

  it('never answers defer and remembers nothing for the record hook', async () => {
    const harness = await createHarness();
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
    expect(specific).toMatchObject({ permissionDecision: 'deny' });
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
  });

  it('reads no approval id off an allow or a denial that carries none', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    expect(approvalIdOf(await run(hook, preToolUse('Read', {})))).toBeUndefined();
    expect(approvalIdOf(await run(hook, preToolUse('Bash', {})))).toBeUndefined();
  });

  it('decides each sibling call of a turn on its own: two calls, two approvals, each with its own correlation', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const [first, second] = await Promise.all([
      run(hook, preToolUse('Write', { to: 'a@example.com' }, { tool_use_id: 'toolu_a' })),
      run(hook, preToolUse('Write', { to: 'b@example.com' }, { tool_use_id: 'toolu_b' })),
    ]);
    const ids = [approvalIdOf(first), approvalIdOf(second)];
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBeDefined();
    expect(ids[0]).not.toBe(ids[1]);
    const correlated = await Promise.all(
      ids.map(async (id) => {
        const read = await harness.governance.api.getApproval(id ?? '');
        return read.ok ? read.data.continuation?.correlation : undefined;
      })
    );
    expect(correlated).toEqual([
      { session_id: 'session-1', tool_use_id: 'toolu_a', mode: 'retry' },
      { session_id: 'session-1', tool_use_id: 'toolu_b', mode: 'retry' },
    ]);
  });

  it('is denied when the step_up carries no approval', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: Record<string, unknown> };
      delete body.data.approval;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('step_up_unsupported');
    expect(approvalIdOf(output)).toBeUndefined();
  });

  it('is denied api_error, not thrown, when a 200 step_up carries approval: null', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: Record<string, unknown> };
      body.data.approval = null;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('api_error');
  });

  it('denies a step_up with policy: null before waiting or consuming, so the approval is not burned', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: Record<string, unknown> };
      body.data.policy = null;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const hooked = run(
      hookOf(harness.options({}, { waitInline: { maxMs: 3000 } })),
      preToolUse('Write', SEND)
    );
    // A person approves while the hook could still be waiting.
    let id: string | undefined;
    for (let i = 0; i < 100 && id === undefined; i++) {
      id = (await openApprovals(harness))[0]?.id;
      await sleep(10);
    }
    if (id !== undefined) await resolveApproval(harness, id, 'approve');
    const output = await hooked;
    expect(denialCodeOf(output)).toBe('api_error');
    expect(harness.requests.filter((r) => /\/(consume|wait)$/.test(r.path))).toEqual([]);
  });

  it('is denied api_error, not thrown, when a 200 allow carries policy: null', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: Record<string, unknown> };
      body.data.policy = null;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Read', { file_path: '/x' }));
    expect(denialCodeOf(output)).toBe('api_error');
  });
});

describe('the answers of decide that are denials', () => {
  it('409 continuation_conflict that names no approval: a second call for the identity of an open approval, from another tool_use_id', async () => {
    // Without the feature `continuations.conflict_approval_id` the 409 carries no approval_id (retry.test.ts has
    // the deployment that names it).
    const harness = await createHarness({}, { conflictApprovalId: false });
    const hook = hookOf(harness.options());
    const first = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_a' }));
    expect(denialCodeOf(first)).toBe('approval_required');
    const second = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_b' }));
    expect(denialCodeOf(second)).toBe('continuation_conflict');
    expect(approvalIdOf(second)).toBeUndefined();
    expect(await openApprovals(harness)).toHaveLength(1);
  });

  it('422 continuation_unsupported: a deployment that keeps no approvals', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions'
        ? problem(422, 'continuation_unsupported')
        : undefined;
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('continuation_unsupported');
    expect(approvalIdOf(output)).toBeUndefined();
  });

  it('400 invalid_continuation: a deployment that does not serve the pull delivery, with a text that says so', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions'
        ? problem(400, 'invalid_continuation')
        : undefined;
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('continuation_refused');
    expect(approvalIdOf(output)).toBeUndefined();
    expect(JSON.stringify(output)).toContain('pull delivery');
  });

  it('keeps another 400 an api_error', async () => {
    const harness = await createHarness();
    harness.intercept = () => problem(400, 'invalid_request');
    expect(denialCodeOf(await run(hookOf(harness.options()), preToolUse('Write', SEND)))).toBe(
      'api_error'
    );
  });

  it('keeps another 409 or 422 an api_error', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    harness.intercept = () => problem(409, 'something_else');
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('api_error');
    harness.intercept = () => problem(422, 'something_else');
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('api_error');
  });
});

describe('an approval the deployment cannot hand to this process', () => {
  it('denies not_locally_executable and withdraws the approval it opened, when no resume token will issue', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: { approval: Record<string, unknown> } };
      body.data.approval.resume_token_will_issue = false;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('not_locally_executable');
    expect(harness.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /v1/decisions',
      expect.stringMatching(/^POST \/v1\/approvals\/[^/]+\/withdraw$/) as string,
    ]);
    expect(await openApprovals(harness)).toHaveLength(0);
  });

  it('withdraws nothing when the decision only matched an approval it did not open (created: false), and carries its id', async () => {
    const harness = await createHarness();
    // The first decide opens the approval; the identical retry (same continuation) matches it: created false.
    const first = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    const id = approvalIdOf(first);
    expect(id).toBeDefined();
    let created: unknown;
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: { approval: Record<string, unknown> } };
      created = body.data.approval.created;
      body.data.approval.resume_token_will_issue = false;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(created).toBe(false);
    expect(denialCodeOf(output)).toBe('not_locally_executable');
    expect(approvalIdOf(output)).toBe(id);
    expect(harness.requests.some((r) => r.path.endsWith('/withdraw'))).toBe(false);
    const open = await openApprovals(harness);
    expect(open.map((approval) => approval.id)).toEqual([id]);
  });

  const unlockable = (harness: Harness): void => {
    const previous = harness.intercept;
    harness.intercept = async (request, body) => {
      const forced = await previous?.(request, body);
      if (forced !== undefined) return forced;
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const data = (await answered.json()) as { data: { approval: Record<string, unknown> } };
      data.data.approval.resume_token_will_issue = false;
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
  };

  it.each([
    [503, 'unavailable'],
    [403, 'not_owner'],
  ])(
    'reports a failed withdraw (%i) to onError and puts the id of the approval that may still be open in the denial',
    async (status, code) => {
      const errors: GovernanceError[] = [];
      const harness = await createHarness({ onError: (error) => errors.push(error) });
      unlockable(harness);
      const decide = harness.intercept;
      harness.intercept = (request, body) =>
        new URL(request.url).pathname.endsWith('/withdraw')
          ? problem(status, code)
          : decide?.(request, body);
      const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
      expect(denialCodeOf(output)).toBe('not_locally_executable');
      const open = await openApprovals(harness);
      expect(open).toHaveLength(1);
      expect(approvalIdOf(output)).toBe(open[0]?.id);
      expect(errors.map((error) => error.code)).toEqual(['withdraw_failed']);
    }
  );

  it('denies with the principal code and the id, instead of throwing, when the principal check fails during the withdraw', async () => {
    const harness = await createHarness();
    const sub = principalOfToken(harness.tokens.creator) ?? '';
    let swapped = false;
    const other = harness.anotherGovernance({
      expectedPrincipal: sub,
      getToken: () => (swapped ? harness.tokens.approver : harness.tokens.creator),
    });
    unlockable(harness);
    const unlocked = harness.intercept;
    harness.intercept = async (request, body) => {
      const answered = await unlocked?.(request, body);
      if (new URL(request.url).pathname === '/v1/decisions') swapped = true;
      return answered;
    };
    const hook = hookOf(governedOptions(other, {}, { toolRefs: REFS }));
    const output = await run(hook, preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('principal_mismatch');
    const open = await openApprovals(harness);
    expect(approvalIdOf(output)).toBe(open[0]?.id);
    expect(harness.requests.some((r) => r.path.endsWith('/withdraw'))).toBe(false);
  });

  it.each([
    ['pending', 'approval_required'],
    ['rejected', 'approval_rejected'],
    ['expired', 'approval_expired'],
    ['withdrawn', 'approval_withdrawn'],
    ['consumed', 'approval_consumed'],
  ])(
    'names an approval the deployment answers as %s (%s) and carries its id',
    async (state, code) => {
      const harness = await createHarness();
      harness.intercept = async (request) => {
        if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
        const answered = await harness.mock.app.fetch(request);
        const body = (await answered.json()) as { data: { approval: Record<string, unknown> } };
        body.data.approval.state = state;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
      expect(denialCodeOf(output)).toBe(code);
      expect(approvalIdOf(output)).toBeDefined();
    }
  );

  it('denies an approval id it cannot carry in a reason', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
      const answered = await harness.mock.app.fetch(request);
      const body = (await answered.json()) as { data: { approval: Record<string, unknown> } };
      body.data.approval.id = 'a b]c';
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('api_error');
    expect(approvalIdOf(output)).toBeUndefined();
  });
});

describe('withdrawApproval', () => {
  it('withdraws an open approval, which frees the identity for a new one', async () => {
    const harness = await createHarness();
    const hook = hookOf(harness.options());
    const id = approvalIdOf(await run(hook, preToolUse('Write', SEND)));
    expect(await withdrawApproval(harness.governance, id ?? '')).toEqual({ ok: true });
    const read = await harness.governance.api.getApproval(id ?? '');
    expect(read.ok && read.data.state).toBe('withdrawn');
    const again = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_02' }));
    expect(denialCodeOf(again)).toBe('approval_required');
    expect(approvalIdOf(again)).not.toBe(id);
  });

  it('reports an approval that cannot be withdrawn as refused, with the answer', async () => {
    const harness = await createHarness();
    const outcome = await withdrawApproval(harness.governance, 'no-such-approval');
    expect(outcome).toMatchObject({ ok: false, reason: 'refused', status: 404 });
    const hook = hookOf(harness.options());
    const id = approvalIdOf(await run(hook, preToolUse('Write', SEND))) ?? '';
    await withdrawApproval(harness.governance, id);
    expect(await withdrawApproval(harness.governance, id)).toMatchObject({
      ok: false,
      reason: 'refused',
      status: 409,
    });
  });

  it('reports an unreachable deployment as unreachable, not as withdrawn', async () => {
    const harness = await createHarness();
    harness.intercept = () => problem(503, 'unavailable');
    expect(await withdrawApproval(harness.governance, 'a1')).toEqual({
      ok: false,
      reason: 'unreachable',
    });
    harness.intercept = () => problem(429, 'rate_limited');
    expect(await withdrawApproval(harness.governance, 'a1')).toEqual({
      ok: false,
      reason: 'unreachable',
    });
  });

  it('lets a failed principal check through as the error it is', async () => {
    const harness = await createHarness();
    const other = harness.anotherGovernance({ expectedPrincipal: 'someone-else' });
    await expect(withdrawApproval(other, 'a1')).rejects.toMatchObject({
      code: 'principal_mismatch',
    });
  });
});

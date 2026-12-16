/**
 * The model's retry of an approved call, driven through the decide hook against the spec mock. The retried call
 * carries a new `tool_use_id`, so decide answers 409 `continuation_conflict` naming the open approval (contract
 * rev 20). A call is allowed only when `/consume` answered; every other outcome here is a denial, and the tests
 * that deny assert that `/consume` was not reached.
 */
import { argDigest } from '@noblecloak/client';
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { approvalIdOf, denialCodeOf, withdrawApproval } from '../src/index.js';
import { redeemApproval } from '../src/redeem.js';
import {
  REFS,
  createHarness,
  hookOf,
  postToolUse,
  preToolUse,
  problem,
  recordHookOf,
  resolveApproval,
  run,
} from './harness.js';
import type { Harness } from './harness.js';

const SEND = { to: 'a@example.com' };

const decisionOf = (output: HookJSONOutput): string | undefined => {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  return specific !== undefined && 'permissionDecision' in specific
    ? specific.permissionDecision
    : undefined;
};

const consumes = (harness: Harness) => harness.requests.filter((r) => r.path.endsWith('/consume'));

const stateOf = async (harness: Harness, id: string): Promise<string | undefined> => {
  const read = await harness.governance.api.getApproval(id);
  return read.ok ? read.data.state : undefined;
};

/** The first call of a session: denied for approval. Returns the approval id. */
async function opened(
  harness: Harness,
  extra: Record<string, unknown> = {},
  input: unknown = SEND
): Promise<string> {
  const denied = await run(hookOf(harness.options()), preToolUse('Write', input, extra));
  expect(denialCodeOf(denied)).toBe('approval_required');
  const id = approvalIdOf(denied);
  if (id === undefined) throw new Error('the call opened no approval');
  return id;
}

/** The first call, and an approver's yes. */
async function approved(harness: Harness, extra: Record<string, unknown> = {}): Promise<string> {
  const id = await opened(harness, extra);
  await resolveApproval(harness, id, 'approve');
  return id;
}

/** A 409 `continuation_conflict` on decisions, naming `approvalId` (or nothing). */
const conflict = (approvalId?: string): Response =>
  new Response(
    JSON.stringify({
      type: 'https://docs.noblecloak.com/problems/continuation_conflict',
      title: 'continuation_conflict',
      status: 409,
      ...(approvalId === undefined ? {} : { approval_id: approvalId }),
    }),
    { status: 409, headers: { 'content-type': 'application/problem+json' } }
  );

describe('the retry of an approved call', () => {
  it('allows it with a new tool_use_id in the same session, consumes the approval once and records it with the approval id', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const options = harness.options();
    const output = await run(
      hookOf(options),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })
    );
    expect(decisionOf(output)).toBe('allow');
    expect(consumes(harness)).toHaveLength(1);
    expect(consumes(harness)[0]?.body).toMatchObject({
      action: { tool_ref: REFS.Write, arguments: SEND },
    });
    expect(await stateOf(harness, id)).toBe('consumed');
    expect(harness.governance.decided('toolu_02')).toMatchObject({
      toolRef: REFS.Write,
      approvalId: id,
    });
    expect(
      await run(
        recordHookOf(options),
        postToolUse('Write', SEND, { ok: true }, { tool_use_id: 'toolu_02' })
      )
    ).toEqual({});
    const records = harness.requests.filter((r) => r.path === '/v1/records');
    expect(records).toHaveLength(1);
    // The record names the policy the approval names, as the inline wait's record does: its id and version
    // only. From contract rev 21 the approval's policy also carries a display `name`, which a record does not
    // (it keeps the bare policy reference), so the expectation is built from the two fields, not the whole read.
    const read = await harness.governance.api.getApproval(id);
    const named = read.ok ? read.data.policy : undefined;
    expect(named).toBeTruthy();
    expect((records[0]?.body as { policy?: unknown } | undefined)?.policy).toEqual({
      id: named?.id,
      version: named?.version,
    });
    expect(records[0]?.body).toMatchObject({
      tool_ref: REFS.Write,
      decision: 'step_up',
      approval_id: id,
      outcome: { status: 'succeeded' },
    });
  });

  it('redeems without waitInline: the retry is not the inline wait', async () => {
    const harness = await createHarness();
    await approved(harness);
    const hook = hookOf(harness.options());
    expect(
      decisionOf(await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })))
    ).toBe('allow');
  });

  it('denies the same call from another session of the same principal, approval_other_session, and the approval stays approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { session_id: 'session-2', tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('approval_other_session');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
    expect(harness.governance.decided('toolu_02')).toBeUndefined();
    expect(await stateOf(harness, id)).toBe('approved');
    // Session 1, which the approval was opened for, still redeems it: session 2 did not use it up.
    const again = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_03' })
    );
    expect(decisionOf(again)).toBe('allow');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('denies the same call from another agent in the same session the same way', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { agent_id: 'agent-7', tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('approval_other_session');
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('denies the main agent when the approval was opened by a subagent', async () => {
    const harness = await createHarness();
    const id = await approved(harness, { agent_id: 'agent-7' });
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('approval_other_session');
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('allows the retry by the subagent that opened the approval (same session, same agent_id)', async () => {
    const harness = await createHarness();
    await approved(harness, { agent_id: 'agent-7' });
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { agent_id: 'agent-7', tool_use_id: 'toolu_02' })
    );
    expect(decisionOf(output)).toBe('allow');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('denies a retry while the approval is pending, approval_pending, with the handle, consuming nothing', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('approval_pending');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('pending');
  });

  it('does not redeem a retry after rejection, withdrawal or expiry: the identity is free and a new approval opens', async () => {
    for (const how of ['reject', 'withdraw', 'expire'] as const) {
      const harness = await createHarness({}, how === 'expire' ? { expireAfterMs: 100 } : {});
      const id = await opened(harness);
      if (how === 'reject') await resolveApproval(harness, id, 'deny');
      if (how === 'withdraw')
        expect(await withdrawApproval(harness.governance, id)).toEqual({ ok: true });
      if (how === 'expire') {
        await new Promise((resolve) => setTimeout(resolve, 200));
        await harness.governance.api.getApproval(id);
      }
      const output = await run(
        hookOf(harness.options()),
        preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })
      );
      expect(decisionOf(output), how).toBe('deny');
      expect(denialCodeOf(output), how).toBe('approval_required');
      expect(approvalIdOf(output), how).not.toBe(id);
      expect(consumes(harness), how).toHaveLength(0);
    }
  });

  it.each([
    ['rejected', 'approval_rejected'],
    ['expired', 'approval_expired'],
    ['withdrawn', 'approval_withdrawn'],
    ['consumed', 'approval_consumed'],
    ['frozen', 'api_error'],
  ] as const)(
    'denies a 409 that names a %s approval as %s, with the handle, and consumes nothing',
    async (state, code) => {
      const harness = await createHarness();
      harness.intercept = (request) => {
        const path = new URL(request.url).pathname;
        if (path === '/v1/decisions') return conflict('apr_gone');
        if (path === '/v1/approvals/apr_gone') {
          return Response.json({ data: { id: 'apr_gone', state } });
        }
        return undefined;
      };
      const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
      expect(denialCodeOf(output)).toBe(code);
      expect(approvalIdOf(output)).toBe('apr_gone');
      expect(harness.requests.some((r) => r.path.includes('/resumption'))).toBe(false);
      expect(consumes(harness)).toHaveLength(0);
    }
  );

  it('does not allow a second retry after a successful one', async () => {
    const harness = await createHarness();
    await approved(harness);
    const hook = hookOf(harness.options());
    expect(
      decisionOf(await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })))
    ).toBe('allow');
    const second = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_03' }));
    expect(decisionOf(second)).toBe('deny');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('applies the replay guard on a retry: after a /consume of unknown outcome the next retry is approval_replayed', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const hook = hookOf(harness.options());
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume') ? problem(503, 'unavailable') : undefined;
    const unknown = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_02' }));
    expect(denialCodeOf(unknown)).toBe('consume_unknown');
    harness.intercept = undefined;
    expect(await stateOf(harness, id)).toBe('approved');
    const before = consumes(harness).length;
    const again = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_03' }));
    expect(denialCodeOf(again)).toBe('approval_replayed');
    expect(consumes(harness)).toHaveLength(before);
  });

  it('denies continuation_conflict when the 409 names no approval (the deployment leaves approval_id out)', async () => {
    const harness = await createHarness({}, { conflictApprovalId: false });
    const id = await approved(harness);
    const before = harness.requests.length;
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('continuation_conflict');
    expect(approvalIdOf(output)).toBeUndefined();
    expect(harness.requests.slice(before).map((r) => r.path)).toEqual(['/v1/decisions']);
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('denies continuation_conflict for an approval id the denial cannot carry', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions' ? conflict('has space]') : undefined;
    const output = await run(hookOf(harness.options()), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('continuation_conflict');
    expect(approvalIdOf(output)).toBeUndefined();
    expect(harness.requests.some((r) => r.path.startsWith('/v1/approvals'))).toBe(false);
  });

  it('opens a new approval for a retry with different arguments, and the approved one stays approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', { to: 'b@example.com' }, { tool_use_id: 'toolu_02' })
    );
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(approvalIdOf(output)).toBeDefined();
    expect(approvalIdOf(output)).not.toBe(id);
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('denies api_error, not unreachable, when the approval read is a 200 with data null or policy null', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const hook = hookOf(harness.options());
    for (const [index, change] of [
      (body: Record<string, unknown>) => ({ ...body, data: null }),
      (body: Record<string, unknown>) => ({
        ...body,
        data: { ...(body.data as object), policy: null },
      }),
    ].entries()) {
      harness.intercept = async (request) => {
        if (new URL(request.url).pathname !== `/v1/approvals/${id}`) return undefined;
        const answered = await harness.mock.app.fetch(request);
        const body = (await answered.json()) as Record<string, unknown>;
        return new Response(JSON.stringify(change(body)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const output = await run(
        hook,
        preToolUse('Write', SEND, { tool_use_id: `toolu_m${String(index)}` })
      );
      expect(denialCodeOf(output), `case ${String(index)}`).toBe('api_error');
      expect(consumes(harness)).toHaveLength(0);
    }
  });

  it('denies unreachable when the approval cannot be read now, and refused reads stay continuation_conflict', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const hook = hookOf(harness.options());
    harness.intercept = (request) =>
      new URL(request.url).pathname === `/v1/approvals/${id}`
        ? problem(503, 'unavailable')
        : undefined;
    const transient = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_02' }));
    expect(denialCodeOf(transient)).toBe('unreachable');
    expect(approvalIdOf(transient)).toBe(id);
    // The client throws on a 5xx (the catch path above) but returns a 408 or 429, which is `isTransient`.
    harness.intercept = (request) =>
      new URL(request.url).pathname === `/v1/approvals/${id}`
        ? problem(429, 'rate_limited')
        : undefined;
    const limited = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_04' }));
    expect(denialCodeOf(limited)).toBe('unreachable');
    expect(approvalIdOf(limited)).toBe(id);
    harness.intercept = (request) =>
      new URL(request.url).pathname === `/v1/approvals/${id}`
        ? problem(404, 'not_found')
        : undefined;
    const refused = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_03' }));
    expect(denialCodeOf(refused)).toBe('continuation_conflict');
    expect(consumes(harness)).toHaveLength(0);
    harness.intercept = undefined;
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('denies aborted when the hook is aborted before the approval is read', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const controller = new AbortController();
    harness.intercept = (request) => {
      if (new URL(request.url).pathname === `/v1/approvals/${id}`) controller.abort();
      return undefined;
    };
    const output = await run(
      hookOf(harness.options()),
      preToolUse('Write', SEND, { tool_use_id: 'toolu_02' }),
      controller.signal
    );
    expect(denialCodeOf(output)).toBe('aborted');
    expect(consumes(harness)).toHaveLength(0);
  });
});

describe('the match a redemption uses', () => {
  const callOf = async (id: string, toolUseId: string, match?: 'strict' | 'retry') => ({
    approvalId: id,
    toolRef: REFS.Write,
    digest: await argDigest(SEND),
    arguments: SEND,
    sessionId: 'session-1',
    toolUseId,
    ...(match === undefined ? {} : { match }),
  });

  it('is strict by default: another tool_use_id is a correlation_mismatch and nothing is consumed', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const signal = new AbortController().signal;
    const strict = await redeemApproval(harness.governance, await callOf(id, 'toolu_02'), signal);
    expect(strict.ok).toBe(false);
    if (!strict.ok) expect(denialCodeOf(strict.output)).toBe('correlation_mismatch');
    expect(consumes(harness)).toHaveLength(0);
    const explicit = await redeemApproval(
      harness.governance,
      await callOf(id, 'toolu_02', 'strict'),
      signal
    );
    expect(explicit.ok).toBe(false);
    expect(consumes(harness)).toHaveLength(0);
    const same = await redeemApproval(harness.governance, await callOf(id, 'toolu_01'), signal);
    expect(same).toEqual({ ok: true });
  });

  it('is the retry match when asked: another tool_use_id redeems', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const signal = new AbortController().signal;
    const retried = await redeemApproval(
      harness.governance,
      await callOf(id, 'toolu_02', 'retry'),
      signal
    );
    expect(retried).toEqual({ ok: true });
    expect(consumes(harness)).toHaveLength(1);
  });
});

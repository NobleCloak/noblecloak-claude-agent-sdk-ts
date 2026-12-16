/**
 * The opt-in inline wait and the redemption of an approved approval, driven through the decide hook against the
 * spec mock. A call is allowed only when `/consume` answered; every other outcome here is a denial, and the
 * tests that deny assert that `/consume` was not reached (or, where it was, that its outcome was not an allow).
 */
import { argDigest } from '@noblecloak/client';
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { principalOfToken } from '../src/governance.js';
import { approvalIdOf, denialCodeOf, governedOptions, withdrawApproval } from '../src/index.js';
import type { GovernanceError } from '../src/index.js';
import {
  REFS,
  createHarness,
  forgeResumption,
  hookOf,
  openApprovals,
  postToolUse,
  preToolUse,
  problem,
  recordHookOf,
  resolveApproval,
  rewriteData,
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

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The hook of a harness with the inline wait on. */
const waitingHook = (harness: Harness, maxMs: number) =>
  hookOf(harness.options({}, { waitInline: { maxMs } }));

/** The hook of a harness with no inline wait: it never redeems. */
const plainHook = (harness: Harness) => hookOf(harness.options());

/** The id of the one approval the creator has open, once the hook has opened it. */
async function pendingId(harness: Harness): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const open = await openApprovals(harness);
    if (open[0] !== undefined) return open[0].id;
    await sleep(10);
  }
  throw new Error('the hook opened no approval');
}

const consumes = (harness: Harness) => harness.requests.filter((r) => r.path.endsWith('/consume'));

/** Opens an approval for `Write` with the plain hook and approves it; returns its id. */
async function approved(harness: Harness, extra: Record<string, unknown> = {}): Promise<string> {
  const denied = await run(plainHook(harness), preToolUse('Write', SEND, extra));
  const id = approvalIdOf(denied);
  if (id === undefined) throw new Error('the call opened no approval');
  await resolveApproval(harness, id, 'approve');
  return id;
}

describe('the inline wait', () => {
  it('allows a call whose approval is approved inside the window, after it consumed the approval', async () => {
    const harness = await createHarness();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    await resolveApproval(harness, id, 'approve');
    const output = await running;
    expect(decisionOf(output)).toBe('allow');
    const order = harness.requests.map((r) => `${r.method} ${r.path}`);
    const index = (suffix: string): number => order.findIndex((entry) => entry.endsWith(suffix));
    expect(index('/v1/decisions')).toBeGreaterThan(-1);
    expect(index(`/v1/approvals/${id}/wait`)).toBeGreaterThan(index('/v1/decisions'));
    expect(index('/resumption')).toBeGreaterThan(index('/wait'));
    expect(index('/.well-known/jwks.json')).toBeGreaterThan(index('/resumption'));
    expect(index('/consume')).toBeGreaterThan(index('/.well-known/jwks.json'));
    expect(consumes(harness)).toHaveLength(1);
    expect(consumes(harness)[0]?.body).toMatchObject({
      action: { tool_ref: REFS.Write, arguments: SEND },
    });
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('consumed');
    // The record hook can link the outcome to the decision.
    expect(harness.governance.decided('toolu_01')?.toolRef).toBe(REFS.Write);
  });

  it('records the outcome of the call it allowed as the step_up it followed, linked to the consumed approval', async () => {
    const harness = await createHarness();
    const options = harness.options({}, { waitInline: { maxMs: 5000 } });
    const running = run(hookOf(options), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    await resolveApproval(harness, id, 'approve');
    expect(decisionOf(await running)).toBe('allow');
    expect(await run(recordHookOf(options), postToolUse('Write', SEND, { ok: true }))).toEqual({});
    const records = harness.requests.filter((r) => r.path === '/v1/records');
    expect(records).toHaveLength(1);
    expect(records[0]?.body).toMatchObject({
      tool_ref: REFS.Write,
      decision: 'step_up',
      approval_id: id,
      outcome: { status: 'succeeded' },
    });
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('consumed');
    expect(read.ok && read.data.outcome_record_id).toEqual(expect.any(String));
  });

  it('waits only when waitInline is set', async () => {
    const harness = await createHarness();
    const output = await run(plainHook(harness), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(harness.requests.some((r) => r.path.endsWith('/wait'))).toBe(false);
  });

  it('denies with the handle when the window runs out, and leaves the approval open', async () => {
    const harness = await createHarness();
    const started = Date.now();
    const output = await run(waitingHook(harness, 300), preToolUse('Write', SEND));
    const elapsed = Date.now() - started;
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(approvalIdOf(output)).toBeDefined();
    expect(elapsed).toBeGreaterThanOrEqual(280);
    expect(elapsed).toBeLessThan(1500);
    expect(await openApprovals(harness)).toHaveLength(1);
    expect(consumes(harness)).toHaveLength(0);
  });

  it('ends the wait early enough that the decide request does not eat the time redeeming needs', async () => {
    const harness = await createHarness();
    // A 1 s hook timeout leaves a 100 ms margin, so the wait may last 900 ms from the start of the hook.
    const hook = hookOf(harness.options({}, { hookTimeoutSeconds: 1, waitInline: { maxMs: 900 } }));
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname === '/v1/decisions') await sleep(500);
      return undefined;
    };
    const started = Date.now();
    const output = await run(hook, preToolUse('Write', SEND));
    const elapsed = Date.now() - started;
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(approvalIdOf(output)).toBeDefined();
    // Uncapped, the wait would run its own 900 ms after the 500 ms decide.
    expect(elapsed).toBeLessThan(1150);
    expect(elapsed).toBeGreaterThanOrEqual(850);
  });

  it('denies a rejected approval and consumes nothing', async () => {
    const harness = await createHarness();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    await resolveApproval(harness, id, 'deny');
    const output = await running;
    expect(denialCodeOf(output)).toBe('approval_rejected');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies an approval the requester withdraws while the hook waits', async () => {
    const harness = await createHarness();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    expect(await withdrawApproval(harness.governance, id)).toEqual({ ok: true });
    const output = await running;
    expect(denialCodeOf(output)).toBe('approval_withdrawn');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies an approval that expired while the hook waited', async () => {
    const harness = await createHarness({}, { expireAfterMs: 200 });
    const running = run(waitingHook(harness, 4000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    await sleep(300);
    // Any read after the deadline moves the approval to expired and wakes the long poll.
    await harness.governance.api.getApproval(id);
    const output = await running;
    expect(denialCodeOf(output)).toBe('approval_expired');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies when the hook is aborted during the wait, and leaves the approval open', async () => {
    const harness = await createHarness();
    const controller = new AbortController();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND), controller.signal);
    await pendingId(harness);
    const started = Date.now();
    controller.abort();
    const output = await running;
    expect(denialCodeOf(output)).toBe('aborted');
    expect(approvalIdOf(output)).toBeDefined();
    expect(Date.now() - started).toBeLessThan(500);
    expect(await openApprovals(harness)).toHaveLength(1);
  });

  it('denies, with the handle, when the wait cannot be answered', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/wait') ? problem(503, 'unavailable') : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('unreachable');
    expect(approvalIdOf(output)).toBeDefined();
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a wait the deployment refuses (404) as api_error', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/wait') ? problem(404, 'not_found') : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('api_error');
    expect(approvalIdOf(output)).toBeDefined();
  });

  it('does not spin on a deployment whose long poll answers pending at once', async () => {
    const harness = await createHarness();
    harness.intercept = async (request) => {
      if (!new URL(request.url).pathname.endsWith('/wait')) return undefined;
      const url = new URL(request.url);
      url.pathname = url.pathname.replace(/\/wait$/, '');
      return harness.mock.app.fetch(new Request(url, { headers: request.headers }));
    };
    const output = await run(waitingHook(harness, 900), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_required');
    const polls = harness.requests.filter((r) => r.path.endsWith('/wait')).length;
    expect(polls).toBeGreaterThan(1);
    expect(polls).toBeLessThanOrEqual(6);
  });

  it('decides sibling calls on their own: the approved one runs, the other is denied with its own handle', async () => {
    const harness = await createHarness();
    const hook = waitingHook(harness, 1500);
    const first = run(
      hook,
      preToolUse('Write', { to: 'a@example.com' }, { tool_use_id: 'toolu_a' })
    );
    const second = run(
      hook,
      preToolUse('Write', { to: 'b@example.com' }, { tool_use_id: 'toolu_b' })
    );
    let target: string | undefined;
    for (let attempt = 0; attempt < 200 && target === undefined; attempt += 1) {
      const open = await openApprovals(harness);
      if (open.length === 2) {
        // The list does not carry arguments; the single read does.
        const read = await Promise.all(
          open.map((row) => harness.governance.api.getApproval(row.id))
        );
        const at = read.findIndex(
          (row) => row.ok && row.data.continuation?.correlation?.tool_use_id === 'toolu_a'
        );
        target = at === -1 ? undefined : open[at]?.id;
      }
      await sleep(10);
    }
    if (target === undefined) throw new Error('the two approvals did not open');
    await resolveApproval(harness, target, 'approve');
    const [a, b] = await Promise.all([first, second]);
    expect(decisionOf(a)).toBe('allow');
    expect(denialCodeOf(b)).toBe('approval_required');
    expect(approvalIdOf(b)).toBeDefined();
    expect(approvalIdOf(b)).not.toBe(target);
    expect(consumes(harness)).toHaveLength(1);
    expect(harness.governance.decided('toolu_a')).toBeDefined();
    expect(harness.governance.decided('toolu_b')).toBeUndefined();
  });
});

describe('redeeming an approval that is already approved', () => {
  it('allows the same call (same session and tool_use_id) when the decide answers its approved approval, with waitInline', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(decisionOf(output)).toBe('allow');
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('consumed');
  });

  it('denies it with the handle, and redeems nothing, without waitInline', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const before = harness.requests.length;
    const output = await run(plainHook(harness), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_required');
    expect(approvalIdOf(output)).toBe(id);
    expect(harness.requests.slice(before).map((r) => r.path)).toEqual(['/v1/decisions']);
    expect(consumes(harness)).toHaveLength(0);
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('approved');
  });
});

describe('a Resumption that must not be trusted', () => {
  it('denies a forged signature and consumes nothing', async () => {
    const harness = await createHarness();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    rewriteData(harness, /\/resumption$/, (data) => {
      const signature = data.signature as string;
      const last = signature.endsWith('A') ? 'B' : 'A';
      data.signature = signature.slice(0, -1) + last;
    });
    await resolveApproval(harness, id, 'approve');
    const output = await running;
    expect(denialCodeOf(output)).toBe('resumption_invalid');
    expect(consumes(harness)).toHaveLength(0);
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('approved');
  });

  it('denies a Resumption whose payload was edited after signing', async () => {
    const harness = await createHarness();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    const id = await pendingId(harness);
    rewriteData(harness, /\/resumption$/, (data) => {
      const [header, payload, signature] = (data.signature as string).split('.');
      const edited = JSON.parse(atob((payload ?? '').replace(/-/g, '+').replace(/_/g, '/'))) as {
        tool_ref: string;
      };
      edited.tool_ref = 'ext:local:other';
      const encoded = btoa(JSON.stringify(edited))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      data.signature = `${header ?? ''}.${encoded}.${signature ?? ''}`;
    });
    await resolveApproval(harness, id, 'approve');
    expect(denialCodeOf(await running)).toBe('resumption_invalid');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('accepts a correctly signed Resumption from a key set it can verify (the forging helper is sound)', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    await forgeResumption(harness, id, () => undefined);
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(decisionOf(output)).toBe('allow');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('denies an expired Resumption', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    await forgeResumption(harness, id, (payload) => {
      payload.expires_at = new Date(Date.now() - 60_000).toISOString();
    });
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_expired');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a signed Resumption whose resolution is not approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    await forgeResumption(harness, id, (payload) => {
      payload.resolution = 'rejected';
    });
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('approval_rejected');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a Resumption signed by a key that is not in the key set', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    await forgeResumption(harness, id, () => undefined);
    const forged = harness.intercept;
    // The key set the deployment really serves does not hold the forging key.
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/.well-known/jwks.json'
        ? undefined
        : forged?.(request, undefined);
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('resumption_invalid');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a signed Resumption of another correlation: wrong session, wrong call, wrong agent, another mode', async () => {
    const mutations: [string, (correlation: Record<string, unknown>) => void][] = [
      ['session', (c) => (c.session_id = 'session-other')],
      ['call', (c) => (c.tool_use_id = 'toolu_other')],
      ['agent', (c) => (c.agent_id = 'agent-7')],
      ['mode', (c) => (c.mode = 'defer')],
    ];
    for (const [name, mutate] of mutations) {
      const harness = await createHarness();
      const id = await approved(harness);
      await forgeResumption(harness, id, (payload) => {
        mutate((payload.continuation as { correlation: Record<string, unknown> }).correlation);
      });
      const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
      expect(denialCodeOf(output), name).toBe('correlation_mismatch');
      expect(consumes(harness), name).toHaveLength(0);
    }
  });

  it('denies a signed Resumption whose continuation is of another kind or delivery, with a matching correlation', async () => {
    const mutations: [string, (continuation: Record<string, unknown>) => void][] = [
      ['kind', (c) => (c.kind = 'langgraph')],
      ['delivery', (c) => (c.delivery = 'push')],
    ];
    for (const [name, mutate] of mutations) {
      const harness = await createHarness();
      const id = await approved(harness);
      await forgeResumption(harness, id, (payload) => {
        mutate(payload.continuation as Record<string, unknown>);
      });
      const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
      expect(denialCodeOf(output), name).toBe('correlation_mismatch');
      expect(consumes(harness), name).toHaveLength(0);
    }
  });

  it('denies a Resumption for other arguments than the call is about to run (digest mismatch)', async () => {
    const harness = await createHarness();
    // An approval of the call with `SEND`, approved.
    const other = await approved(harness, { tool_use_id: 'toolu_other' });
    // The decide of a call with different arguments answers with that approval.
    const changed = { to: 'mallory@example.com' };
    const digest = await argDigest(changed);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions'
        ? Response.json({
            data: {
              decision: 'step_up',
              action_digest: digest,
              enforced: true,
              approval: {
                id: other,
                state: 'approved',
                created: false,
                created_at: '2026-12-09T00:00:00Z',
                resume_token_will_issue: true,
              },
            },
          })
        : undefined;
    const output = await run(
      waitingHook(harness, 5000),
      preToolUse('Write', changed, { tool_use_id: 'toolu_other' })
    );
    expect(denialCodeOf(output)).toBe('digest_mismatch');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a Resumption for another tool than the call is about to run (tool mismatch)', async () => {
    const harness = await createHarness();
    const other = await approved(harness, { tool_use_id: 'toolu_other' });
    const digest = await argDigest(SEND);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions'
        ? Response.json({
            data: {
              decision: 'step_up',
              action_digest: digest,
              enforced: true,
              approval: {
                id: other,
                state: 'approved',
                created: false,
                created_at: '2026-12-09T00:00:00Z',
                resume_token_will_issue: true,
              },
            },
          })
        : undefined;
    // The same arguments, mapped to another tool.
    const hook = hookOf(
      harness.options(
        {},
        { toolRefs: { ...REFS, Write: 'mcp:tracker:search' }, waitInline: { maxMs: 5000 } }
      )
    );
    const output = await run(hook, preToolUse('Write', SEND, { tool_use_id: 'toolu_other' }));
    expect(denialCodeOf(output)).toBe('tool_mismatch');
    expect(consumes(harness)).toHaveLength(0);
  });

  it("denies session A's approval presented by session B, consumes nothing, and leaves it to session A", async () => {
    const harness = await createHarness();
    const hook = waitingHook(harness, 5000);
    const inA = { session_id: 'session-A', tool_use_id: 'toolu_a' };
    const id = approvalIdOf(await run(hook, preToolUse('Write', SEND, inA))) ?? '';
    await resolveApproval(harness, id, 'approve');
    const digest = await argDigest(SEND);
    // A decide answer that hands session B the approval session A opened (the deployment would answer 409
    // continuation_conflict; this is the defence if it did not).
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/decisions'
        ? Response.json({
            data: {
              decision: 'step_up',
              action_digest: digest,
              enforced: true,
              approval: {
                id,
                state: 'approved',
                created: false,
                created_at: '2026-12-09T00:00:00Z',
                resume_token_will_issue: true,
              },
            },
          })
        : undefined;
    const inB = { session_id: 'session-B', tool_use_id: 'toolu_a' };
    const replayed = await run(hook, preToolUse('Write', SEND, inB));
    expect(denialCodeOf(replayed)).toBe('correlation_mismatch');
    const otherCall = await run(
      hook,
      preToolUse('Write', SEND, { session_id: 'session-A', tool_use_id: 'toolu_other' })
    );
    expect(denialCodeOf(otherCall)).toBe('correlation_mismatch');
    const subagent = await run(hook, preToolUse('Write', SEND, { ...inA, agent_id: 'agent-7' }));
    expect(denialCodeOf(subagent)).toBe('correlation_mismatch');
    expect(consumes(harness)).toHaveLength(0);
    // Session A, which the approval was opened for, still redeems it: B did not use it up.
    harness.intercept = undefined;
    expect(decisionOf(await run(hook, preToolUse('Write', SEND, inA)))).toBe('allow');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('denies a Resumption that is for another approval than the one the answer named', async () => {
    const harness = await createHarness();
    // An approval of the call, approved, whose signed Resumption is kept and whose approval is then consumed.
    const first = await approved(harness);
    const kept = await harness.governance.api.getResumption(first);
    if (!kept.ok || kept.data.resume_token === undefined) throw new Error('no Resumption to keep');
    await harness.governance.api.consume(first, kept.data.resume_token, REFS.Write, SEND);
    // The same call opens a second approval, which is approved; the deployment answers its Resumption with
    // the first one: validly signed, for the same tool, arguments and call, but for another approval.
    const second = await approved(harness);
    expect(second).not.toBe(first);
    const keptJson = kept.data;
    harness.intercept = (request) =>
      new URL(request.url).pathname === `/v1/approvals/${second}/resumption`
        ? Response.json({ data: keptJson })
        : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('resumption_invalid');
    expect(approvalIdOf(output)).toBe(second);
    expect(consumes(harness)).toHaveLength(1); // only the setup's own consume of the first approval
  });

  it('denies a signed Resumption with no resume token: the deployment runs that tool', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    await forgeResumption(harness, id, (payload) => {
      delete payload.resume_token;
    });
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('not_locally_executable');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
  });

  it('reads the resume token from the signed payload, not from the unsigned body of the read', async () => {
    const harness = await createHarness();
    await approved(harness);
    let signed: unknown;
    rewriteData(harness, /\/resumption$/, (data) => {
      signed = data.resume_token;
      data.resume_token = 'tampered-token';
    });
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(decisionOf(output)).toBe('allow');
    expect(typeof signed).toBe('string');
    expect(consumes(harness)[0]?.body).toMatchObject({ resume_token: signed });
  });
});

describe('redeeming fails closed', () => {
  it('denies when the Resumption cannot be read, writes nothing, and the same call is redeemed once the deployment answers', async () => {
    const harness = await createHarness();
    await approved(harness);
    let failing = true;
    harness.intercept = (request) =>
      failing && new URL(request.url).pathname.endsWith('/resumption')
        ? problem(503, 'unavailable')
        : undefined;
    const hook = waitingHook(harness, 5000);
    const first = await run(hook, preToolUse('Write', SEND));
    expect(denialCodeOf(first)).toBe('unreachable');
    expect(approvalIdOf(first)).toBeDefined();
    expect(consumes(harness)).toHaveLength(0);
    failing = false;
    expect(decisionOf(await run(hook, preToolUse('Write', SEND)))).toBe('allow');
  });

  it('denies when the key set cannot be read', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/.well-known/jwks.json'
        ? problem(503, 'unavailable')
        : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('unreachable');
    expect(consumes(harness)).toHaveLength(0);
  });

  it.each([
    ['obligation_expired', 'approval_expired'],
    ['continuation_expired', 'approval_expired'],
    ['obligation_withdrawn', 'approval_withdrawn'],
    ['already_resumed', 'approval_consumed'],
  ])('maps a Resumption answered 409 %s to %s', async (problemCode, code) => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/resumption') ? problem(409, problemCode) : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe(code);
    expect(consumes(harness)).toHaveLength(0);
  });

  it('denies a Resumption that is not there yet (404) as unavailable, and any other refusal as api_error', async () => {
    const harness = await createHarness();
    await approved(harness);
    const hook = waitingHook(harness, 5000);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/resumption') ? problem(404, 'not_found') : undefined;
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('approval_unavailable');
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/resumption') ? problem(403, 'not_owner') : undefined;
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('api_error');
  });
});

describe('a /consume whose outcome is unknown is never an allow', () => {
  it('denies on a 5xx, reports consume_unknown, and does not try the approval again', async () => {
    const errors: GovernanceError[] = [];
    const harness = await createHarness({ onError: (error) => errors.push(error) });
    const id = await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume') ? problem(503, 'unavailable') : undefined;
    const hook = waitingHook(harness, 5000);
    const first = await run(hook, preToolUse('Write', SEND));
    expect(decisionOf(first)).toBe('deny');
    expect(denialCodeOf(first)).toBe('consume_unknown');
    expect(approvalIdOf(first)).toBe(id);
    expect(errors.map((error) => error.code)).toEqual(['consume_unknown']);
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
    // The approval may be spent, so this process does not send /consume for it a second time.
    harness.intercept = undefined;
    const second = await run(hook, preToolUse('Write', SEND));
    expect(denialCodeOf(second)).toBe('approval_replayed');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('denies when the request throws', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) => {
      if (new URL(request.url).pathname.endsWith('/consume')) throw new Error('socket hang up');
      return undefined;
    };
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('consume_unknown');
  });

  it('denies when the hook is aborted while /consume is in flight', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume')
        ? new Promise<Response>(() => undefined)
        : undefined;
    const controller = new AbortController();
    const running = run(waitingHook(harness, 5000), preToolUse('Write', SEND), controller.signal);
    await sleep(150);
    controller.abort();
    const output = await running;
    expect(denialCodeOf(output)).toBe('consume_unknown');
    expect(decisionOf(output)).toBe('deny');
  });

  it('denies a /consume the deployment refuses, as consume_refused', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume')
        ? problem(409, 'obligation_consumed')
        : undefined;
    const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('consume_refused');
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
  });

  it('denies a /consume answered 429 without using the approval up: the next identical call redeems it', async () => {
    const errors: GovernanceError[] = [];
    const harness = await createHarness({ onError: (error) => errors.push(error) });
    const id = await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume') ? problem(429, 'rate_limited') : undefined;
    const hook = waitingHook(harness, 5000);
    const first = await run(hook, preToolUse('Write', SEND));
    expect(decisionOf(first)).toBe('deny');
    expect(denialCodeOf(first)).toBe('unreachable');
    expect(approvalIdOf(first)).toBe(id);
    expect(errors).toEqual([]); // a 429 was not processed: nothing is unknown
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
    harness.intercept = undefined;
    const second = await run(hook, preToolUse('Write', SEND));
    expect(decisionOf(second)).toBe('allow');
    expect(consumes(harness)).toHaveLength(2);
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('consumed');
  });

  it.each([
    ['state', { state: 'pending' }],
    ['approval_id', { approval_id: 'appr_other' }],
    ['tool_ref', { tool_ref: 'tool:other' }],
    ['action_digest', { action_digest: `sha256:${'0'.repeat(64)}` }],
  ])(
    'denies a 200 /consume whose %s is not this call’s, as consume_mismatch and reports it',
    async (_member, change) => {
      const errors: GovernanceError[] = [];
      const harness = await createHarness({ onError: (error) => errors.push(error) });
      const id = await approved(harness);
      rewriteData(harness, /\/consume$/, (data) => {
        Object.assign(data, change);
      });
      const output = await run(waitingHook(harness, 5000), preToolUse('Write', SEND));
      expect(decisionOf(output)).toBe('deny');
      expect(denialCodeOf(output)).toBe('consume_mismatch');
      expect(approvalIdOf(output)).toBe(id);
      expect(errors.map((error) => error.code)).toEqual(['consume_unknown']);
      expect(harness.governance.decided('toolu_01')).toBeUndefined();
    }
  );

  it('keeps a 5xx /consume used up: the next call is denied without a second /consume', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname.endsWith('/consume') ? problem(503, 'unavailable') : undefined;
    const hook = waitingHook(harness, 5000);
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('consume_unknown');
    harness.intercept = undefined;
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('approval_replayed');
    expect(consumes(harness)).toHaveLength(1);
  });

  it('keeps a /consume whose request threw used up (it may have been sent)', async () => {
    const harness = await createHarness();
    await approved(harness);
    harness.intercept = (request) => {
      if (new URL(request.url).pathname.endsWith('/consume')) throw new Error('socket hang up');
      return undefined;
    };
    const hook = waitingHook(harness, 5000);
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('consume_unknown');
    harness.intercept = undefined;
    expect(denialCodeOf(await run(hook, preToolUse('Write', SEND)))).toBe('approval_replayed');
  });
});

describe('the principal check', () => {
  it('denies, with the principal code and the handle, a redemption whose token turns out to be another principal’s', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const sub = principalOfToken(harness.tokens.creator) ?? '';
    let swapped = false;
    const other = harness.anotherGovernance({
      expectedPrincipal: sub,
      getToken: () => (swapped ? harness.tokens.approver : harness.tokens.creator),
    });
    const hook = hookOf(
      governedOptions(other, {}, { toolRefs: REFS, waitInline: { maxMs: 5000 } })
    );
    // The decide goes out as the expected principal; the token changes before the Resumption is read.
    harness.intercept = (request) => {
      if (new URL(request.url).pathname === '/v1/decisions') swapped = true;
      return undefined;
    };
    const output = await run(hook, preToolUse('Write', SEND));
    expect(denialCodeOf(output)).toBe('principal_mismatch');
    expect(approvalIdOf(output)).toBe(id);
    expect(consumes(harness)).toHaveLength(0);
  });

  describe('when the token fails only at /consume (after the key set was read)', () => {
    /** A governed hook whose `getToken` is `token()`, and the sub the creator's token names. */
    async function consumeSide(
      token: (swapped: boolean) => string,
      onError?: (error: GovernanceError) => void
    ) {
      const harness = await createHarness();
      const id = await approved(harness);
      const state = { swapped: false };
      const other = harness.anotherGovernance({
        expectedPrincipal: principalOfToken(harness.tokens.creator) ?? '',
        getToken: () => token(state.swapped),
        ...(onError === undefined ? {} : { onError }),
      });
      const hook = hookOf(
        governedOptions(other, {}, { toolRefs: REFS, waitInline: { maxMs: 5000 } })
      );
      // The Resumption and the key set are read as the creator; the token changes before /consume.
      harness.intercept = (request) => {
        if (new URL(request.url).pathname === '/.well-known/jwks.json') state.swapped = true;
        return undefined;
      };
      return { harness, id, hook, state };
    }

    it('denies with the principal code and does not use the approval up: a later call with a good token redeems it once', async () => {
      let creator = '';
      let approver = '';
      const errors: GovernanceError[] = [];
      const probe = await consumeSide(
        (swapped) => (swapped ? approver : creator),
        (error) => errors.push(error)
      );
      creator = probe.harness.tokens.creator;
      approver = probe.harness.tokens.approver;
      const first = await run(probe.hook, preToolUse('Write', SEND));
      expect(denialCodeOf(first)).toBe('principal_mismatch');
      expect(approvalIdOf(first)).toBe(probe.id);
      expect(consumes(probe.harness)).toHaveLength(0); // no /consume left the process
      expect(errors.map((error) => error.code)).toEqual(['principal_mismatch']);
      probe.state.swapped = false;
      probe.harness.intercept = undefined;
      const second = await run(probe.hook, preToolUse('Write', SEND));
      expect(decisionOf(second)).toBe('allow');
      expect(consumes(probe.harness)).toHaveLength(1);
      const third = await run(probe.hook, preToolUse('Write', SEND));
      expect(decisionOf(third)).toBe('deny');
      expect(consumes(probe.harness)).toHaveLength(1);
    });

    it('does the same when getToken throws', async () => {
      let creator = '';
      const probe = await consumeSide((swapped) => {
        if (swapped) throw new Error('token service down');
        return creator;
      });
      creator = probe.harness.tokens.creator;
      const first = await run(probe.hook, preToolUse('Write', SEND));
      expect(decisionOf(first)).toBe('deny');
      expect(denialCodeOf(first)).toBe('unreachable');
      expect(approvalIdOf(first)).toBe(probe.id);
      expect(consumes(probe.harness)).toHaveLength(0);
      probe.state.swapped = false;
      probe.harness.intercept = undefined;
      expect(decisionOf(await run(probe.hook, preToolUse('Write', SEND)))).toBe('allow');
      expect(consumes(probe.harness)).toHaveLength(1);
    });
  });
});

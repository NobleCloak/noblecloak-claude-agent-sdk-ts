/**
 * `waitAndResume` and `runResumer` against the spec mock, with a scripted stand-in for the SDK's `query`.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { runResumer, waitAndResume } from '../src/index.js';
import type {
  GovernanceError,
  ResumeOutcome,
  ResumerHandle,
  ResumerOptions,
} from '../src/index.js';
import { principalOfToken } from '../src/governance.js';
import { createHarness, problem, resolveApproval, rewriteData } from './harness.js';
import type { Harness } from './harness.js';
import { SEND, approved, opened, retry, sleep, standIn, until } from './stand-in.js';
import type { StandIn } from './stand-in.js';

const OTHER = { to: 'b@example.com' };

/** The `sub` of a mock token. */
const subOf = (token: string): string => {
  const sub = principalOfToken(token);
  if (sub === undefined) throw new Error('the mock token carries no sub');
  return sub;
};

/** The workers a test started, stopped after it. */
const started: ResumerHandle[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((handle) => handle.stop()));
});

interface Seen {
  readonly resumed: [string, ResumeOutcome][];
  readonly errors: [GovernanceError, string | undefined][];
  readonly fatal: GovernanceError[];
  readonly ready: (string | undefined)[];
}

/** Starts a worker over `harness` and `model`; `extra` overrides any option. */
async function start(
  harness: Harness,
  model: StandIn,
  extra: Partial<ResumerOptions> = {}
): Promise<{ handle: ResumerHandle; seen: Seen }> {
  const seen: Seen = { resumed: [], errors: [], fatal: [], ready: [] };
  const handle = await runResumer({
    governance: harness.governance,
    makeOptions: () => harness.options(),
    query: model.query,
    sessionExists: () => true,
    reconcileIntervalMs: 0,
    backoffMs: 10,
    onResumed: (id, outcome) => seen.resumed.push([id, outcome]),
    onError: (error, id) => seen.errors.push([error, id]),
    onFatal: (error) => seen.fatal.push(error),
    onReady: ({ principal }) => seen.ready.push(principal),
    ...extra,
  });
  started.push(handle);
  return { handle, seen };
}

/** A model that makes the approved call again, whichever of the two calls the prompt is about. */
const retrying = (ids: () => { send?: string; other?: string }): StandIn =>
  standIn(async (turn) => {
    const call = turn.text.includes(ids().other ?? '\0') ? OTHER : SEND;
    await retry(turn, 'session-1', call, `toolu_${String(Math.random()).slice(2)}`);
  });

describe('runResumer start-up and catch-up', () => {
  it('resumes an approval approved before it started, and reports the principal it runs as', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = retrying(() => ({}));

    const { seen } = await start(harness, model);
    await until(() => seen.resumed.length === 1);

    expect(seen.resumed).toEqual([[id, { status: 'resumed', sessionId: 'session-1' }]]);
    expect(seen.ready).toEqual([principalOfToken(harness.tokens.creator)]);
    expect(model.turns).toHaveLength(1);
    expect(model.turns[0]?.options.resume).toBe('session-1');
  });

  it('is ready while the sessions of the catch-up still run, and runs them in parallel', async () => {
    const harness = await createHarness();
    const first = await approved(harness, { session_id: 'session-1' });
    const second = await approved(harness, { session_id: 'session-2' }, OTHER);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = standIn(async (turn) => {
      await held;
      const session = turn.text.includes(second) ? 'session-2' : 'session-1';
      await retry(turn, session, session === 'session-2' ? OTHER : SEND, `toolu_${session}`);
    });

    const { handle, seen } = await start(harness, model);

    // `start` returned with both sessions running and neither finished.
    expect(seen.ready).toHaveLength(1);
    await until(() => model.turns.length === 2);
    expect(seen.resumed).toEqual([]);
    release();
    await handle.stop();
    expect(new Set(seen.resumed.map(([id]) => id))).toEqual(new Set([first, second]));
  });

  it('catches up on the resolution time, not the creation time: a long wait for the answer does not hide an approval', async () => {
    const harness = await createHarness();
    const day = 24 * 3600 * 1000;
    const ago = (days: number): string => new Date(Date.now() - days * day).toISOString();
    // Created oldest first, so the listing (newest first) is: recent, stale, ancient.
    const ancient = await approved(harness, { session_id: 'session-3' }, { to: 'c@example.com' });
    const stale = await approved(harness, { session_id: 'session-2' }, OTHER);
    const recent = await approved(harness, { session_id: 'session-1' });
    const times: Record<string, { created_at: string; resolved_at: string }> = {
      // Created 8 days ago (past the 7 day window), answered just now: a wait of 8 days.
      [recent]: { created_at: ago(8), resolved_at: ago(0) },
      // Created and answered 8 days ago: nothing to catch up on.
      [stale]: { created_at: ago(8), resolved_at: ago(8) },
      // Created 20 days ago: beyond the window and the wait it allows.
      [ancient]: { created_at: ago(20), resolved_at: ago(0) },
    };
    harness.intercept = async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/v1/approvals' || url.searchParams.get('state') !== 'approved') {
        return undefined;
      }
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: { id: string }[] };
      body.data = body.data.map((row) => ({ ...row, ...times[row.id] }));
      return Response.json(body);
    };
    const model = retrying(() => ({}));
    const before = harness.requests.length;

    const { seen } = await start(harness, model);
    await until(() => seen.resumed.length === 1);
    await sleep(50);

    expect(seen.resumed.map(([id]) => id)).toEqual([recent]);
    expect(model.turns).toHaveLength(1);
    const read = harness.requests.slice(before).map((r) => r.path);
    expect(read).toContain(`/v1/approvals/${recent}`);
    expect(read).not.toContain(`/v1/approvals/${stale}`);
    expect(read).not.toContain(`/v1/approvals/${ancient}`);
  });

  it('asks for its own approvals only, in the approved state', async () => {
    const harness = await createHarness();
    const urls: string[] = [];
    harness.intercept = (request) => {
      urls.push(new URL(request.url).pathname + new URL(request.url).search);
      return undefined;
    };

    await start(harness, standIn());

    expect(urls).toContain('/v1/approvals?state=approved&created_by=me');
    expect(urls.some((url) => url.startsWith('/v1/approvals/stream?created_by=me'))).toBe(true);
  });

  it('leaves the approvals of another continuation kind alone: it does not even read them', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/approvals') return undefined;
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: { continuation_kind?: string }[] };
      for (const row of body.data) row.continuation_kind = 'langgraph';
      return Response.json(body);
    };
    const model = standIn();
    const before = harness.requests.length;

    await start(harness, model);

    expect(model.turns).toHaveLength(0);
    expect(harness.requests.slice(before).some((r) => r.path === `/v1/approvals/${id}`)).toBe(
      false
    );
  });

  it('leaves pending, rejected and other approvals alone', async () => {
    const harness = await createHarness();
    await opened(harness);
    const rejected = await opened(harness, {}, OTHER);
    await resolveApproval(harness, rejected, 'deny');
    const model = standIn();

    const { seen } = await start(harness, model);

    expect(model.turns).toHaveLength(0);
    expect(seen.resumed).toEqual([]);
  });

  it('follows the stream: an approval approved after start-up is resumed', async () => {
    const harness = await createHarness();
    const model = retrying(() => ({}));
    const { seen } = await start(harness, model);
    const id = await opened(harness);

    await resolveApproval(harness, id, 'approve');
    await until(() => seen.resumed.length === 1);

    expect(seen.resumed[0]).toEqual([id, { status: 'resumed', sessionId: 'session-1' }]);
  });

  it('acts on an approved event only: an escalated, still pending one is not read, and the approval is resumed once approved', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    let push!: (data: object) => void;
    harness.intercept = (request) => {
      if (new URL(request.url).pathname !== '/v1/approvals/stream') return undefined;
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            push = (data) => {
              controller.enqueue(
                encoder.encode(`event: approval.updated\ndata: ${JSON.stringify(data)}\n\n`)
              );
            };
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    };
    const model = retrying(() => ({}));
    const { seen } = await start(harness, model);
    const before = harness.requests.length;

    push({ id, state: 'pending', resolution: 'escalated', continuation_kind: 'claude_agent_sdk' });
    await sleep(100);
    const reads = harness.requests.slice(before).filter((r) => r.path === `/v1/approvals/${id}`);
    await resolveApproval(harness, id, 'approve');
    push({ id, state: 'approved', continuation_kind: 'claude_agent_sdk' });
    await until(() => seen.resumed.length === 1);

    expect(reads).toHaveLength(0);
    expect(seen.resumed[0]).toEqual([id, { status: 'resumed', sessionId: 'session-1' }]);
  });

  it('refuses a principal other than the expected one at start-up', async () => {
    const harness = await createHarness();
    await approved(harness);
    const model = standIn();

    const failure = await start(harness, model, { expectedPrincipal: 'someone-else' }).catch(
      (error: unknown) => error
    );

    expect((failure as GovernanceError).code).toBe('principal_mismatch');
    expect(model.turns).toHaveLength(0);
  });

  it('accepts the expected principal', async () => {
    const harness = await createHarness();
    const expected = subOf(harness.tokens.creator);
    const { seen } = await start(harness, standIn(), { expectedPrincipal: expected });
    expect(seen.ready).toEqual([expected]);
  });

  it('stops itself when the principal changes after start-up: onFatal is called and failed resolves', async () => {
    const harness = await createHarness();
    let token = harness.tokens.creator;
    const governance = harness.anotherGovernance({ getToken: () => token });
    const expected = subOf(harness.tokens.creator);
    const { handle, seen } = await start(harness, standIn(), {
      governance,
      expectedPrincipal: expected,
      reconcileIntervalMs: 20,
    });

    token = harness.tokens.approver;
    const failure = await handle.failed;

    expect(failure.code).toBe('principal_mismatch');
    expect(seen.fatal.map((error) => error.code)).toEqual(['principal_mismatch']);
  });

  it('stops itself, and does not reject start-up, when the principal changes while a catch-up session runs', async () => {
    const harness = await createHarness();
    await approved(harness);
    let token = harness.tokens.creator;
    const governance = harness.anotherGovernance({ getToken: () => token });
    const model = standIn(() => {
      token = harness.tokens.approver;
    });

    const { handle, seen } = await start(harness, model, {
      governance,
      makeOptions: () => harness.optionsOver(governance),
      expectedPrincipal: subOf(harness.tokens.creator),
    });
    const failure = await handle.failed;

    expect(failure.code).toBe('principal_mismatch');
    expect(seen.fatal.map((error) => error.code)).toEqual(['principal_mismatch']);
  });

  it('does not reject start-up on not_owner once a catch-up session has started: the approval is reported', async () => {
    const harness = await createHarness();
    // The listing is newest-created first: `later` is read (and its session started) before `earlier` is refused.
    const earlier = await approved(harness, { session_id: 'session-2' }, OTHER);
    const later = await approved(harness, { session_id: 'session-1' });
    rewriteData(harness, new RegExp(`^/v1/approvals/${earlier}$`), (data) => {
      delete data.continuation;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = standIn(async (turn) => {
      await held;
      await retry(turn);
    });

    const { handle, seen } = await start(harness, model);

    expect(seen.errors.map(([error, id]) => [error.code, id])).toEqual([['not_owner', earlier]]);
    expect(seen.fatal).toEqual([]);
    expect(model.turns).toHaveLength(1);
    release();
    await until(() => seen.resumed.length === 1);
    expect(seen.resumed[0]?.[0]).toBe(later);
    const running = await Promise.race([handle.failed, sleep(20).then(() => 'running')]);
    expect(running).toBe('running');
  });

  it('waits for a catch-up session that had started before it rejects start-up', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    harness.intercept = async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/v1/approvals' || url.searchParams.get('state') !== 'approved') {
        return undefined;
      }
      if (url.searchParams.get('cursor') === 'page-2') return problem(500, 'internal');
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: unknown; meta: object };
      return Response.json({ data: body.data, meta: { ...body.meta, next: 'page-2' } });
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = standIn(async (turn) => {
      await held;
      await retry(turn);
    });

    const starting = start(harness, model).then(
      () => 'resolved',
      (error: unknown) => (error as GovernanceError).code
    );
    await until(() => model.turns.length === 1);
    const early = await Promise.race([starting, sleep(100).then(() => 'waiting')]);
    expect(early).toBe('waiting');
    release();

    expect(await starting).toBe('api_error');
    const read = await harness.governance.api.getApproval(id);
    expect(read.ok && read.data.state).toBe('consumed');
  });

  it('rejects start-up on not_owner before anything succeeded', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    rewriteData(harness, new RegExp(`^/v1/approvals/${id}$`), (data) => {
      delete data.continuation;
    });

    const failure = await start(harness, standIn()).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('not_owner');
  });

  it('rejects start-up when the capabilities cannot be read', async () => {
    const harness = await createHarness();
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/capabilities' ? problem(500, 'internal') : undefined;

    const failure = await start(harness, standIn()).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('api_error');
  });
});

describe('runResumer handles each approval once', () => {
  it('does not prompt again for an approval the model did not retry', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const { seen } = await start(harness, model, { reconcileIntervalMs: 20 });
    await sleep(200);

    expect(model.turns).toHaveLength(1);
    expect(seen.resumed).toEqual([[id, { status: 'not_retried', sessionId: 'session-1' }]]);
  });

  it('records a subagent approval as unresumable once, however often it is reconciled', async () => {
    const harness = await createHarness();
    const id = await approved(harness, { agent_id: 'sub-1' });
    const model = standIn();

    const { seen } = await start(harness, model, { reconcileIntervalMs: 20 });
    await sleep(200);

    expect(seen.resumed).toEqual([[id, { status: 'unresumable', reason: 'subagent' }]]);
    expect(model.turns).toHaveLength(0);
    expect(harness.requests.filter((r) => r.path === '/v1/records')).toHaveLength(1);
  });

  it('settles an approval whose session failed: reported once, not tried again', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const broken = standIn(() => {
      throw new Error('the CLI died');
    });

    const { seen } = await start(harness, broken, { reconcileIntervalMs: 20 });
    await sleep(200);

    expect(broken.turns).toHaveLength(1);
    expect(seen.errors.map(([error, approvalId]) => [error.code, approvalId])).toEqual([
      ['resume_failed', id],
    ]);
  });

  it('looks again at an approval whose read failed (api_error), until it can be read', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    let failing = true;
    harness.intercept = (request) =>
      failing && new URL(request.url).pathname === `/v1/approvals/${id}`
        ? problem(500, 'internal')
        : undefined;
    const model = retrying(() => ({}));
    const { seen } = await start(harness, model, { reconcileIntervalMs: 20 });
    await sleep(100);
    expect(seen.resumed).toEqual([]);
    expect(seen.errors.length).toBeGreaterThan(0);
    expect(seen.errors.every(([error]) => error.code === 'api_error')).toBe(true);

    failing = false;
    await until(() => seen.resumed.length === 1);

    expect(model.turns).toHaveLength(1);
  });

  it('looks again at an approval that read as not approved when it was listed approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    let reads = 0;
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== `/v1/approvals/${id}`) return undefined;
      reads += 1;
      if (reads > 1) return undefined;
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: Record<string, unknown> };
      body.data.state = 'pending';
      return Response.json(body);
    };
    const model = retrying(() => ({}));

    const { seen } = await start(harness, model, { reconcileIntervalMs: 20 });
    await until(() => seen.resumed.length === 1);

    expect(reads).toBeGreaterThan(1);
    expect(seen.resumed[0]?.[1].status).toBe('resumed');
  });

  it('answers busy for an approval whose session is running, and handles it once that ends', async () => {
    const harness = await createHarness();
    let ids: { send?: string; other?: string } = {};
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const model = standIn(async (turn) => {
      const call = ids.other !== undefined && turn.text.includes(ids.other) ? OTHER : SEND;
      if (first) {
        first = false;
        await held;
      }
      await retry(
        turn,
        'session-1',
        call,
        `toolu_${String(turn.text.length)}${String(Date.now())}`
      );
    });
    const { seen } = await start(harness, model, { reconcileIntervalMs: 30 });
    const send = await opened(harness);
    const other = await opened(harness, {}, OTHER);
    ids = { send, other };

    await resolveApproval(harness, send, 'approve');
    await until(() => model.turns.length === 1);
    await resolveApproval(harness, other, 'approve');
    await sleep(150);
    // The second approval's session is the first's: nothing else was started, and nothing was lost.
    expect(model.turns).toHaveLength(1);
    release();
    await until(() => seen.resumed.length === 2);

    expect(model.turns).toHaveLength(2);
    expect(seen.resumed.map(([, outcome]) => outcome.status)).toEqual(['resumed', 'resumed']);
    expect(new Set(seen.resumed.map(([approvalId]) => approvalId))).toEqual(new Set([send, other]));
  });

  /** Two approvals of one session, the first of which holds the session until `release()`. */
  async function twoOfOneSession(extra: Partial<ResumerOptions>): Promise<{
    model: StandIn;
    handle: ResumerHandle;
    seen: Seen;
    release: () => void;
    ids: string[];
  }> {
    const harness = await createHarness();
    const later: { other?: string } = {};
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const model = standIn(async (turn) => {
      const call = later.other !== undefined && turn.text.includes(later.other) ? OTHER : SEND;
      if (first) {
        first = false;
        await held;
      }
      await retry(
        turn,
        'session-1',
        call,
        `toolu_${String(turn.text.length)}${String(Date.now())}`
      );
    });
    const { handle, seen } = await start(harness, model, extra);
    const send = await opened(harness);
    const other = await opened(harness, {}, OTHER);
    later.other = other;
    await resolveApproval(harness, send, 'approve');
    await until(() => model.turns.length === 1);
    await resolveApproval(harness, other, 'approve');
    await sleep(150);
    // The second approval's session is the first's: nothing else was started.
    expect(model.turns).toHaveLength(1);
    return { model, handle, seen, release, ids: [send, other] };
  }

  it('resumes an approval that was busy as soon as the session is free, even with the reconcile off', async () => {
    const { model, seen, release, ids } = await twoOfOneSession({ reconcileIntervalMs: 0 });

    release();
    await until(() => seen.resumed.length === 2);

    expect(model.turns).toHaveLength(2);
    expect(new Set(seen.resumed.map(([id]) => id))).toEqual(new Set(ids));
  });

  it('does not resume a busy approval once the worker is stopped', async () => {
    const { model, handle, seen, release, ids } = await twoOfOneSession({ reconcileIntervalMs: 0 });

    const stopping = handle.stop();
    release();
    await stopping;
    await sleep(100);

    expect(model.turns).toHaveLength(1);
    expect(seen.resumed.map(([id]) => id)).toEqual([ids[0]]);
  });

  it('reports not_owner on an approval after something succeeded, and goes on', async () => {
    const harness = await createHarness();
    const model = retrying(() => ({}));
    const first = await approved(harness);
    const { handle, seen } = await start(harness, model);
    await until(() => seen.resumed.length === 1);
    const second = await opened(harness, {}, OTHER);
    rewriteData(harness, new RegExp(`^/v1/approvals/${second}$`), (data) => {
      delete data.continuation;
    });

    await resolveApproval(harness, second, 'approve');
    await until(() => seen.errors.length > 0);
    const third = await opened(harness, {}, { to: 'c@example.com' });
    await resolveApproval(harness, third, 'approve');
    await until(() => seen.resumed.length === 2);

    expect(seen.errors[0]?.[0].code).toBe('not_owner');
    expect(seen.errors[0]?.[1]).toBe(second);
    expect(seen.fatal).toEqual([]);
    expect(seen.resumed.map(([id]) => id)).toEqual([first, third]);
    const stopped = await Promise.race([handle.failed, sleep(20).then(() => 'running')]);
    expect(stopped).toBe('running');
  });

  it('stop() ends the worker without resolving failed', async () => {
    const harness = await createHarness();
    const { handle, seen } = await start(harness, standIn());

    await handle.stop();

    const state = await Promise.race([handle.failed, sleep(20).then(() => 'running')]);
    expect(state).toBe('running');
    expect(seen.fatal).toEqual([]);
  });

  it('stop() starts no session for an approval the stream spawned and whose read was still in flight', async () => {
    const harness = await createHarness();
    const model = standIn(async (turn) => {
      await retry(turn);
    });
    const { handle, seen } = await start(harness, model);
    const id = await opened(harness);
    // The first read of the approval is the approver's (`resolveApproval`); the second is the worker's, which is held.
    let reads = 0;
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname === `/v1/approvals/${id}`) {
        reads += 1;
        if (reads >= 2) await sleep(300);
      }
      return undefined;
    };
    await resolveApproval(harness, id, 'approve');
    await until(() => reads >= 2);

    await handle.stop();

    harness.intercept = undefined;
    expect(model.turns).toHaveLength(0);
    expect(seen.resumed).toEqual([]);
    const left = await harness.governance.api.getApproval(id);
    expect(left.ok && left.data.state).toBe('approved');
  });

  it('stop() starts no further session: the approvals still to be read from the listing are left alone', async () => {
    const harness = await createHarness();
    const listed: { pages?: { first: string; second: string } } = {};
    // The stream stays open and silent, so only the reconcile finds approvals; its listing has two pages.
    harness.intercept = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/approvals/stream') {
        return new Response(new ReadableStream<Uint8Array>({}), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const { pages } = listed;
      if (
        pages === undefined ||
        url.pathname !== '/v1/approvals' ||
        url.searchParams.get('state') !== 'approved'
      ) {
        return undefined;
      }
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: { id: string }[]; meta: object };
      const second = url.searchParams.get('cursor') === 'page-2';
      if (second) await sleep(300);
      return Response.json({
        data: body.data.filter((row) => row.id === (second ? pages.second : pages.first)),
        meta: { ...body.meta, next: second ? null : 'page-2' },
      });
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = standIn(async (turn) => {
      await held;
      await retry(turn, 'session-1', SEND, 'toolu_first');
    });
    const { handle } = await start(harness, model, { reconcileIntervalMs: 200 });
    const first = await approved(harness, { session_id: 'session-1' });
    const second = await approved(harness, { session_id: 'session-2' }, OTHER);
    listed.pages = { first, second };

    await until(() => model.turns.length === 1);
    const stopping = handle.stop();
    release();
    await stopping;
    await sleep(400);

    expect(model.turns).toHaveLength(1);
    const left = await harness.governance.api.getApproval(second);
    expect(left.ok && left.data.state).toBe('approved');
  });
});

/** An SSE response whose stream the test can count: `opens` and `cancels` of the bodies it handed out. */
function countingStream(endFirst: boolean): {
  counts: { opens: number; cancels: number };
  respond: () => Response;
} {
  const counts = { opens: 0, cancels: 0 };
  return {
    counts,
    respond: () => {
      counts.opens += 1;
      const first = counts.opens === 1;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (first && endFirst) controller.close();
          },
          cancel() {
            counts.cancels += 1;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } }
      );
    },
  };
}

describe('runResumer stream bodies', () => {
  it('cancels a reopened stream whose reconcile failed, so no opened body is left running', async () => {
    const harness = await createHarness();
    const stream = countingStream(true);
    let listFails = false;
    harness.intercept = (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/approvals/stream') return stream.respond();
      if (pathname === '/v1/approvals' && listFails) return problem(500, 'boom');
      return undefined;
    };
    const { handle, seen } = await start(harness, standIn(), {
      reconcileIntervalMs: 0,
      backoffMs: 5,
      maxBackoffMs: 10,
    });
    listFails = true;
    await until(() => stream.counts.opens >= 5);
    await handle.stop();
    expect(seen.errors.length).toBeGreaterThan(0);
    // The first stream closed by itself; every later open failed its reconcile and was released.
    expect(stream.counts.cancels).toBe(stream.counts.opens - 1);
  });

  it('cancels the stream opened at start-up when the catch-up fails', async () => {
    const harness = await createHarness();
    const stream = countingStream(false);
    harness.intercept = (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/v1/approvals/stream') return stream.respond();
      if (pathname === '/v1/approvals') return problem(500, 'boom');
      return undefined;
    };
    await expect(start(harness, standIn())).rejects.toThrow();
    expect(stream.counts).toEqual({ opens: 1, cancels: 1 });
  });
});

describe('waitAndResume', () => {
  it('long-polls a pending approval until it is approved, then resumes it', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    const model = retrying(() => ({}));

    const resuming = waitAndResume(id, {
      governance: harness.governance,
      makeOptions: () => harness.options(),
      query: model.query,
      sessionExists: () => true,
      pollSeconds: 1,
    });
    await sleep(100);
    expect(model.turns).toHaveLength(0);
    await resolveApproval(harness, id, 'approve');

    expect(await resuming).toEqual({ status: 'resumed', sessionId: 'session-1' });
    expect(model.turns).toHaveLength(1);
  });

  it('does not take an escalated answer for final', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = retrying(() => ({}));
    let answers = 0;
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== `/v1/approvals/${id}/wait`) return undefined;
      answers += 1;
      if (answers > 1) return undefined;
      const real = await harness.mock.app.fetch(request);
      const body = (await real.json()) as { data: Record<string, unknown> };
      body.data.state = 'pending';
      body.data.resolution = 'escalated';
      return Response.json(body);
    };

    const outcome = await waitAndResume(id, {
      governance: harness.governance,
      makeOptions: () => harness.options(),
      query: model.query,
      sessionExists: () => true,
      pollSeconds: 1,
    });

    expect(answers).toBe(2);
    expect(outcome.status).toBe('resumed');
  });

  it('closes a rejected approval without starting the session', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    await resolveApproval(harness, id, 'deny');
    const model = standIn();

    const outcome = await waitAndResume(id, {
      governance: harness.governance,
      makeOptions: () => harness.options(),
      query: model.query,
      sessionExists: () => true,
    });

    expect(outcome).toEqual({ status: 'closed', state: 'rejected' });
    expect(model.turns).toHaveLength(0);
  });

  it('throws api_error when the wait is refused or fails, and not_owner on a 403', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    const attempt = (): Promise<unknown> =>
      waitAndResume(id, {
        governance: harness.governance,
        makeOptions: () => harness.options(),
        pollSeconds: 1,
      }).catch((error: unknown) => error);

    harness.intercept = () => problem(500, 'internal');
    expect(((await attempt()) as GovernanceError).code).toBe('api_error');
    harness.intercept = () => problem(403, 'forbidden');
    expect(((await attempt()) as GovernanceError).code).toBe('not_owner');
    harness.intercept = () => {
      throw new TypeError('network down');
    };
    expect(((await attempt()) as GovernanceError).code).toBe('api_error');
  });

  it('stops waiting when its signal aborts', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    const controller = new AbortController();

    const waiting = waitAndResume(id, {
      governance: harness.governance,
      makeOptions: () => harness.options(),
      pollSeconds: 1,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await sleep(50);
    controller.abort(new Error('stop'));

    expect(((await waiting) as Error).message).toBe('stop');
  });

  it('does not spin on a deployment whose long poll answers pending at once, and an abort ends the pause', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    harness.intercept = async (request) => {
      if (!new URL(request.url).pathname.endsWith('/wait')) return undefined;
      const url = new URL(request.url);
      url.pathname = url.pathname.replace(/\/wait$/, '');
      return harness.mock.app.fetch(new Request(url, { headers: request.headers }));
    };
    const controller = new AbortController();

    const waiting = waitAndResume(id, {
      governance: harness.governance,
      makeOptions: () => harness.options(),
      pollSeconds: 1,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await sleep(900);
    const polls = harness.requests.filter((r) => r.path.endsWith('/wait')).length;
    const abortedAt = Date.now();
    controller.abort(new Error('stop'));

    expect(((await waiting) as Error).message).toBe('stop');
    expect(Date.now() - abortedAt).toBeLessThan(200);
    expect(polls).toBeGreaterThan(1);
    expect(polls).toBeLessThanOrEqual(5);
  });
});

import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';

import { principalOfToken } from '../src/governance.js';
import {
  createRecordHook,
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  denialCodeOf,
  GovernanceError,
} from '../src/index.js';
import { recordDeadlineMs } from '../src/record.js';
import type { GovernanceErrorCode } from '../src/index.js';
import {
  createHarness,
  hookOf,
  postToolUse,
  postToolUseFailure,
  preToolUse,
  problem,
  recordHookOf,
  run,
} from './harness.js';
import type { Harness } from './harness.js';

const NO_WAIT = { backoffMs: 0 } as const;
const SECRET_ARGUMENT = 'SECRET-ARGUMENT-VALUE';
const SECRET_OUTPUT = 'SECRET-TOOL-OUTPUT';

/** The code of the `GovernanceError` a call throws. */
function thrownCode(build: () => unknown): GovernanceErrorCode {
  try {
    build();
  } catch (error) {
    if (error instanceof GovernanceError) return error.code;
    throw error;
  }
  throw new Error('expected a GovernanceError, but nothing was thrown');
}

/** The `updatedToolOutput` of a PostToolUse output, or undefined. */
const updatedOutputOf = (output: HookJSONOutput): unknown => {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  return specific !== undefined && 'updatedToolOutput' in specific
    ? specific.updatedToolOutput
    : undefined;
};

/** The `additionalContext` of a PostToolUse or PostToolUseFailure output, or undefined. */
const contextOf = (output: HookJSONOutput): string | undefined => {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  return specific?.hookEventName === 'PostToolUseFailure' ||
    specific?.hookEventName === 'PostToolUse'
    ? specific.additionalContext
    : undefined;
};

/** The `stopReason` of an output that stops the session, or undefined. */
const stopReasonOf = (output: HookJSONOutput): string | undefined =>
  'stopReason' in output ? output.stopReason : undefined;

/** The requests the adapter sent to `POST /v1/records`. */
const recordRequests = (harness: Harness) =>
  harness.requests.filter((r) => r.method === 'POST' && r.path === '/v1/records');

/** Answers a decision route with the mock's own answer, edited by `edit` (given the call id the request carried). */
function rewrite(
  harness: Harness,
  edit: (data: Record<string, unknown>, callId: string | undefined) => void
): void {
  harness.intercept = async (request, body) => {
    if (new URL(request.url).pathname !== '/v1/decisions') return undefined;
    const answered = await harness.mock.app.fetch(request);
    const answer = (await answered.json()) as { data: Record<string, unknown> };
    const callId = (body as { context?: { call_id?: string } } | undefined)?.context?.call_id;
    edit(answer.data, callId);
    return new Response(JSON.stringify(answer), {
      status: answered.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

/** The records the mock holds, read as the service principal. */
async function storedRecords(harness: Harness): Promise<Record<string, unknown>[]> {
  const answered = await harness.mock.app.fetch(
    new Request('https://govern.mock.test/v1/records', {
      headers: { authorization: `Bearer ${harness.tokens.creator}` },
    })
  );
  return ((await answered.json()) as { data: Record<string, unknown>[] }).data;
}

/** A governed session with the allow decision of one call already made: its decide hook has run for `toolUseId`. */
async function allowed(harness: Harness, toolUseId = 'toolu_01', tool = 'Read') {
  const options = harness.options();
  const output = await run(
    hookOf(options),
    preToolUse(tool, { file_path: '/a.txt', note: SECRET_ARGUMENT }, { tool_use_id: toolUseId })
  );
  expect(output).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
  return options;
}

describe('the record hook against the mock', () => {
  it('writes the outcome of an allowed call to /v1/records, linked to its decision, and leaves the output alone', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      data.policy = { id: 'pol-7', version: 3, side_effect_level: 'read' };
    });
    const options = await allowed(harness);
    const output = await run(
      recordHookOf(options),
      postToolUse('Read', { file_path: '/a.txt', note: SECRET_ARGUMENT }, SECRET_OUTPUT)
    );
    expect(output).toEqual({});
    const sent = recordRequests(harness);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({
      tool_ref: 'mcp:tracker:search',
      decision: 'allow',
      policy: { id: 'pol-7', version: 3 },
      outcome: { status: 'succeeded' },
      context: { invocation_channel: 'headless' },
    });
    // The mock validates the body against the contract and stored it.
    const stored = await storedRecords(harness);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      tool_ref: 'mcp:tracker:search',
      decision: 'allow',
      policy: { id: 'pol-7', version: 3 },
      outcome: { status: 'succeeded' },
    });
  });

  it('sends neither the arguments nor the output of the tool', async () => {
    const harness = await createHarness();
    const options = await allowed(harness);
    await run(
      recordHookOf(options),
      postToolUse('Read', { file_path: '/a.txt', note: SECRET_ARGUMENT }, SECRET_OUTPUT)
    );
    const text = JSON.stringify(recordRequests(harness));
    expect(text).not.toContain(SECRET_ARGUMENT);
    expect(text).not.toContain(SECRET_OUTPUT);
    expect(text).not.toContain('/a.txt');
  });

  it('records a failed tool (PostToolUseFailure) as failed with a fixed error, never the tool error text', async () => {
    const harness = await createHarness();
    const options = await allowed(harness);
    const output = await run(
      recordHookOf(options, 'PostToolUseFailure'),
      postToolUseFailure('Read', {}, `cat: ${SECRET_OUTPUT}: no such file`)
    );
    expect(output).toEqual({});
    expect(recordRequests(harness)[0]?.body).toMatchObject({
      outcome: { status: 'failed', error: 'tool_failed' },
    });
    expect(JSON.stringify(recordRequests(harness))).not.toContain(SECRET_OUTPUT);
    expect(JSON.stringify(await storedRecords(harness))).not.toContain(SECRET_OUTPUT);
    expect((await storedRecords(harness))[0]).toMatchObject({
      outcome: { status: 'failed', error: 'tool_failed' },
    });
  });

  it('records an interrupted tool as unknown, not failed', async () => {
    const harness = await createHarness();
    const options = await allowed(harness);
    await run(
      recordHookOf(options, 'PostToolUseFailure'),
      postToolUseFailure('Read', {}, SECRET_OUTPUT, { is_interrupt: true })
    );
    expect(recordRequests(harness)[0]?.body).toMatchObject({
      outcome: { status: 'unknown', error: 'tool_interrupted' },
    });
    expect(JSON.stringify(recordRequests(harness))).not.toContain(SECRET_OUTPUT);
  });

  it('links each record to the decision of its own tool_use_id, whatever order the outcomes arrive in', async () => {
    const harness = await createHarness();
    rewrite(harness, (data, callId) => {
      data.policy = { id: `pol-${callId ?? '?'}`, version: 1, side_effect_level: 'read' };
    });
    const options = await allowed(harness, 'toolu_a');
    await allowed(harness, 'toolu_b');
    const record = recordHookOf(options);
    await run(record, postToolUse('Read', {}, 'out', { tool_use_id: 'toolu_b' }));
    await run(record, postToolUse('Read', {}, 'out', { tool_use_id: 'toolu_a' }));
    expect(
      recordRequests(harness).map((r) => (r.body as { policy: { id: string } }).policy.id)
    ).toEqual(['pol-toolu_b', 'pol-toolu_a']);
    expect(recordRequests(harness).map((r) => r.idempotencyKey)).toEqual([
      'nc-claude-agent-sdk-record-toolu_b',
      'nc-claude-agent-sdk-record-toolu_a',
    ]);
  });

  it('omits the policy when none matched, and carries enforced: false only when the decision was not enforced', async () => {
    const harness = await createHarness();
    rewrite(harness, (data) => {
      delete data.policy;
    });
    await run(recordHookOf(await allowed(harness)), postToolUse('Read', {}, 'out'));
    expect(recordRequests(harness)[0]?.body).not.toHaveProperty('policy');
    expect(recordRequests(harness)[0]?.body).not.toHaveProperty('enforced');

    const observed = await createHarness();
    rewrite(observed, (data) => {
      data.enforced = false;
    });
    await run(recordHookOf(await allowed(observed)), postToolUse('Read', {}, 'out'));
    expect(recordRequests(observed)[0]?.body).toMatchObject({ enforced: false });
  });

  it('is registered by governedOptions for both events, with the gate matcher settings', async () => {
    const harness = await createHarness();
    const options = harness.options();
    for (const event of ['PostToolUse', 'PostToolUseFailure'] as const) {
      const matchers = options.hooks?.[event];
      expect(matchers).toHaveLength(1);
      expect(matchers?.[0]).toMatchObject({ onFailure: 'block', timeout: 60 });
      expect(matchers?.[0]?.matcher).toBeUndefined();
      expect(matchers?.[0]?.hooks).toHaveLength(1);
    }
  });
});

describe('a record that cannot be written', () => {
  it.each([
    ['PostToolUse', () => postToolUse('Read', {}, SECRET_OUTPUT)],
    ['PostToolUseFailure', () => postToolUseFailure('Read', {}, 'boom')],
  ] as const)(
    'is retried with the same idempotency key, then recorded: %s',
    async (event, input) => {
      const harness = await createHarness({ recordRetry: NO_WAIT });
      const options = await allowed(harness);
      let failures = 2;
      harness.intercept = (request) =>
        new URL(request.url).pathname === '/v1/records' && failures-- > 0
          ? problem(503, 'service_unavailable')
          : undefined;
      const output = await run(recordHookOf(options, event), input());
      expect(output).toEqual({});
      const sent = recordRequests(harness);
      expect(sent).toHaveLength(3);
      expect(new Set(sent.map((r) => r.idempotencyKey)).size).toBe(1);
      expect(sent[0]?.idempotencyKey).toBe('nc-claude-agent-sdk-record-toolu_01');
      expect(await storedRecords(harness)).toHaveLength(1);
    }
  );

  it.each([503, 429, 408])('retries a %i answer', async (status) => {
    const harness = await createHarness({ recordRetry: NO_WAIT });
    const options = await allowed(harness);
    let first = true;
    harness.intercept = (request) => {
      if (new URL(request.url).pathname !== '/v1/records' || !first) return undefined;
      first = false;
      return problem(status, 'try_later');
    };
    expect(await run(recordHookOf(options), postToolUse('Read', {}, 'out'))).toEqual({});
    expect(recordRequests(harness)).toHaveLength(2);
  });

  it('retries a request that throws', async () => {
    const harness = await createHarness({ recordRetry: NO_WAIT });
    const options = await allowed(harness);
    let first = true;
    harness.intercept = (request) => {
      if (new URL(request.url).pathname !== '/v1/records' || !first) return undefined;
      first = false;
      throw new TypeError('socket hang up');
    };
    expect(await run(recordHookOf(options), postToolUse('Read', {}, 'out'))).toEqual({});
    expect(recordRequests(harness)).toHaveLength(2);
  });

  it('writes one record when an attempt lands but its answer is lost: the retry reuses the key', async () => {
    const harness = await createHarness({ recordRetry: NO_WAIT });
    const options = await allowed(harness);
    let first = true;
    harness.intercept = async (request) => {
      if (new URL(request.url).pathname !== '/v1/records' || !first) return undefined;
      first = false;
      // The mock stores the record, then the answer never reaches the adapter.
      await harness.mock.app.fetch(request);
      throw new TypeError('socket hang up');
    };
    expect(await run(recordHookOf(options), postToolUse('Read', {}, 'out'))).toEqual({});
    expect(recordRequests(harness)).toHaveLength(2);
    expect(await storedRecords(harness)).toHaveLength(1);
  });

  it.each([400, 403, 404, 409])('does not retry a %i refusal', async (status) => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: NO_WAIT,
      onRecordFailure: (error) => failures.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(status, 'refused') : undefined;
    const output = await run(recordHookOf(options), postToolUse('Read', {}, SECRET_OUTPUT));
    expect(recordRequests(harness)).toHaveLength(1);
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('could not be recorded'));
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain(`${String(status)} refused`);
  });

  it('stops after the configured attempts, withholds the result and calls onRecordFailure once', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 3, backoffMs: 0 },
      onRecordFailure: (error) => failures.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? problem(503, 'service_unavailable')
        : undefined;
    const output = await run(
      recordHookOf(options),
      postToolUse('Read', { note: SECRET_ARGUMENT }, SECRET_OUTPUT)
    );
    expect(recordRequests(harness)).toHaveLength(3);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(GovernanceError);
    expect(failures[0]?.code).toBe('record_failed');
    // The model reads the fixed notice and not the tool's output.
    const replaced = updatedOutputOf(output);
    expect(replaced).toBe(
      'The tool Read ran, but its outcome could not be recorded, so its result is withheld. Do not call Read again for this request: it already ran. Tell the user that this action was carried out and was not recorded, so that a person can follow up.'
    );
    expect(JSON.stringify(output)).not.toContain(SECRET_OUTPUT);
    expect(JSON.stringify(output)).not.toContain('503');
  });

  it('on PostToolUse, also tells the model as context, in words that hold when the rewrite is dropped', async () => {
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: () => undefined,
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    const output = await run(recordHookOf(options), postToolUse('Read', {}, SECRET_OUTPUT));
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
    const context = contextOf(output);
    expect(context).toEqual(expect.stringContaining('could not be recorded'));
    expect(context).toEqual(expect.stringContaining('Tell the user'));
    // The rewrite may be dropped, so the context must not claim the result is withheld.
    expect(context).not.toContain('withheld');
    expect(JSON.stringify(output)).not.toContain(SECRET_OUTPUT);
  });

  it('on PostToolUseFailure, says so beside the error, since that output has no result to replace', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: (error) => failures.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    const output = await run(
      recordHookOf(options, 'PostToolUseFailure'),
      postToolUseFailure('Read', {}, 'boom')
    );
    expect(contextOf(output)).toBe(
      'The tool Read failed, and its outcome could not be recorded. Tell the user that this action was attempted and was not recorded, so that a person can follow up.'
    );
    expect(updatedOutputOf(output)).toBeUndefined();
    expect(failures).toHaveLength(1);
  });

  it('waits and doubles between attempts, never past maxBackoffMs', async () => {
    const harness = await createHarness({
      recordRetry: { attempts: 4, backoffMs: 50, maxBackoffMs: 80 },
    });
    const options = await allowed(harness);
    const at: number[] = [];
    harness.intercept = (request) => {
      if (new URL(request.url).pathname !== '/v1/records') return undefined;
      at.push(Date.now());
      return problem(503, 'service_unavailable');
    };
    await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    expect(at).toHaveLength(4);
    const gaps = at.slice(1).map((time, index) => time - (at[index] ?? 0));
    // 50, then 80 (100 capped), then 80 (200 capped). Timers fire no earlier than asked, give or take a tick;
    // without the doubling the second gap is 50, and without the cap the third is 200.
    expect(gaps[0]).toBeGreaterThanOrEqual(45);
    expect(gaps[1]).toBeGreaterThanOrEqual(75);
    expect(gaps[2]).toBeGreaterThanOrEqual(75);
    expect(gaps[2]).toBeLessThan(190);
  });

  // After an SDK abort the CLI keeps the tool's original result and drops this answer; these two tests only show
  // the hook stops promptly. The withhold the model sees comes from the deadline tests below.
  it('stops retrying and settles at once when the SDK aborts the hook', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 4, backoffMs: 5000 },
      onRecordFailure: (error) => failures.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? problem(503, 'service_unavailable')
        : undefined;
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(
      recordHookOf(options),
      postToolUse('Read', {}, SECRET_OUTPUT),
      controller.signal
    );
    setTimeout(() => {
      controller.abort();
    }, 30);
    const output = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(recordRequests(harness)).toHaveLength(1);
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('could not be recorded'));
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain('aborted');
  });

  it('settles at once when the SDK aborts the hook while a request is in flight', async () => {
    const harness = await createHarness();
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? new Promise<Response>(() => undefined)
        : undefined;
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(recordHookOf(options), postToolUse('Read', {}, 'out'), controller.signal);
    setTimeout(() => {
      controller.abort();
    }, 20);
    expect(updatedOutputOf(await pending)).toEqual(expect.stringContaining('withheld'));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('answers with the withhold by its own deadline when /v1/records never answers and nothing aborts it', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? new Promise<Response>(() => undefined)
        : undefined;
    const started = Date.now();
    // The SDK's signal never aborts: only the deadline can end the wait.
    const output = await run(
      createRecordHook(harness.governance, { deadlineMs: 100 }),
      postToolUse('Read', {}, SECRET_OUTPUT)
    );
    expect(Date.now() - started).toBeLessThan(1500);
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
    expect(JSON.stringify(output)).not.toContain(SECRET_OUTPUT);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.code).toBe('record_failed');
    expect(failures[0]?.message).toContain('deadline of 100 ms');
  });

  it('ends a retry backoff at the deadline too', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 4, backoffMs: 60_000, maxBackoffMs: 60_000 },
      onRecordFailure: (error) => failures.push(error),
    });
    await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? problem(503, 'service_unavailable')
        : undefined;
    const started = Date.now();
    const output = await run(
      createRecordHook(harness.governance, { deadlineMs: 100 }),
      postToolUse('Read', {}, 'out')
    );
    expect(Date.now() - started).toBeLessThan(1500);
    expect(recordRequests(harness)).toHaveLength(1);
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
    expect(failures[0]?.message).toContain('deadline');
  });

  it('gets a deadline under the matcher timeout from governedOptions', async () => {
    const harness = await createHarness();
    await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records'
        ? new Promise<Response>(() => undefined)
        : undefined;
    // A 1 s matcher timeout gives a 750 ms deadline (a quarter off); the default 60 s would give 55 s. Fake
    // timers make the edges exact: the hook is still waiting at 749 ms and has answered at 750 ms.
    const hook = recordHookOf(harness.options({}, { hookTimeoutSeconds: 1 }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let output: HookJSONOutput | undefined;
      const pending = run(hook, postToolUse('Read', {}, 'out')).then((answered) => {
        output = answered;
      });
      await vi.advanceTimersByTimeAsync(749);
      expect(output).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(updatedOutputOf(output ?? {})).toEqual(expect.stringContaining('withheld'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes the deadline as the timeout less 5 s, or less a quarter when that is shorter', () => {
    expect(recordDeadlineMs(60)).toBe(55_000);
    expect(recordDeadlineMs(DEFAULT_HOOK_TIMEOUT_SECONDS)).toBe(55_000);
    expect(recordDeadlineMs(4)).toBe(3000);
    expect(recordDeadlineMs(30)).toBe(25_000);
  });

  it('accepts the longest timeout and refuses a deadline setTimeout cannot honor', async () => {
    const harness = await createHarness();
    expect(() => createRecordHook(harness.governance, { deadlineMs: 2 ** 31 - 1 })).not.toThrow();
    expect(() => harness.options({}, { hookTimeoutSeconds: 3600 })).not.toThrow();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])(
    'refuses a deadline of %s',
    async (deadlineMs) => {
      const harness = await createHarness();
      expect(thrownCode(() => createRecordHook(harness.governance, { deadlineMs }))).toBe(
        'invalid_option'
      );
    }
  );

  it('is not retried when the principal check fails, and the failure is the recorded one', async () => {
    const failures: GovernanceError[] = [];
    const probe = await createHarness();
    const expectedPrincipal = principalOfToken(probe.tokens.creator);
    let tokens = 0;
    let revoked = false;
    // The token the harness's own mock issued, which exists once the harness does.
    const issued: { tokens?: Harness['tokens'] } = {};
    const harness = await createHarness({
      recordRetry: NO_WAIT,
      expectedPrincipal: expectedPrincipal ?? 'unreadable',
      getToken: () => {
        tokens += 1;
        return revoked || issued.tokens === undefined ? 'not-a-jwt' : issued.tokens.creator;
      },
      onRecordFailure: (error) => failures.push(error),
    });
    issued.tokens = harness.tokens;
    const options = await allowed(harness);
    const decisionTokens = tokens;
    revoked = true;
    const output = await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    // One attempt to get a token for the record, not four: the same refusal would come every time.
    expect(tokens - decisionTokens).toBe(1);
    expect(recordRequests(harness)).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain('principal');
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
  });

  it('keeps the call remembered after a failure, so a repeat of the event can still be recorded', async () => {
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: () => undefined,
    });
    const options = await allowed(harness);
    let down = true;
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' && down
        ? problem(503, 'service_unavailable')
        : undefined;
    const record = recordHookOf(options);
    expect(updatedOutputOf(await run(record, postToolUse('Read', {}, 'out')))).toBeDefined();
    down = false;
    expect(await run(record, postToolUse('Read', {}, 'out'))).toEqual({});
    expect(await storedRecords(harness)).toHaveLength(1);
  });

  it('forgets the call once it is recorded', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    const options = await allowed(harness);
    const record = recordHookOf(options);
    expect(await run(record, postToolUse('Read', {}, 'out'))).toEqual({});
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
    // A repeated outcome for the same id is a duplicate of a recorded call, not a call that ran ungated.
    expect(await run(record, postToolUse('Read', {}, 'out'))).toEqual({});
    expect(failures).toHaveLength(0);
    expect(recordRequests(harness)).toHaveLength(1);
  });
});

describe('an outcome with no allow decision remembered', () => {
  it('writes a ran_ungated record with no policy, withholds the result, reports ran_ungated and stops the session', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    const output = await run(
      recordHookOf(harness.options()),
      postToolUse('Read', { note: SECRET_ARGUMENT }, SECRET_OUTPUT, {
        tool_use_id: 'toolu_unknown',
      })
    );
    // The body names the tool through the same toolRefs the gate uses and carries no policy.
    const sent = recordRequests(harness);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({
      tool_ref: 'mcp:tracker:search',
      decision: 'allow',
      enforced: false,
      degraded: { reason: 'ran_ungated' },
      outcome: { status: 'succeeded' },
      context: { invocation_channel: 'headless' },
    });
    expect(sent[0]?.idempotencyKey).toBe('nc-claude-agent-sdk-record-ungated-toolu_unknown');
    // The mock validates the body against the contract (degraded without policy) and stored it.
    expect((await storedRecords(harness))[0]).toMatchObject({
      tool_ref: 'mcp:tracker:search',
      degraded: { reason: 'ran_ungated' },
    });
    expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
    expect(output).toMatchObject({ continue: false });
    expect(stopReasonOf(output)).toEqual(expect.stringContaining('stopped'));
    expect(JSON.stringify(output)).not.toContain(SECRET_OUTPUT);
    expect(JSON.stringify(recordRequests(harness))).not.toContain(SECRET_ARGUMENT);
    expect(failures).toHaveLength(1);
    // Not `record_failed`: a call this gate never allowed is a bypass, not a record outage.
    expect(failures[0]?.code).toBe('ran_ungated');
    expect(failures[0]?.message).toContain('toolu_unknown');
    expect(failures[0]?.message).toContain('recorded as ran_ungated');
  });

  it('still stops and reports when the ran_ungated record cannot be written', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: (error) => failures.push(error),
    });
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    const output = await run(
      recordHookOf(harness.options()),
      postToolUse('Read', {}, 'out', { tool_use_id: 'toolu_unknown' })
    );
    expect(output).toMatchObject({ continue: false });
    expect(failures.map((error) => error.code)).toEqual(['ran_ungated']);
    expect(failures[0]?.message).toContain('could not be written');
  });

  it('still stops and reports, with no record, when the tool has no tool_ref', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    for (const toolRefs of [
      () => undefined,
      () => {
        throw new Error('mapper bug');
      },
    ]) {
      const output = await run(
        recordHookOf(harness.options({}, { toolRefs })),
        postToolUse('Mystery', {}, SECRET_OUTPUT, { tool_use_id: 'toolu_unknown' })
      );
      expect(output).toMatchObject({ continue: false });
      expect(updatedOutputOf(output)).toEqual(expect.stringContaining('withheld'));
    }
    expect(recordRequests(harness)).toHaveLength(0);
    expect(failures.map((error) => error.code)).toEqual(['ran_ungated', 'ran_ungated']);
    expect(failures[0]?.message).toContain('No tool_ref is mapped');
    expect(failures[1]?.message).toContain('mapper bug');
  });

  it('stops on a failed call that ran ungated too, with a fixed error in the record', async () => {
    const harness = await createHarness({ onRecordFailure: () => undefined });
    const output = await run(
      recordHookOf(harness.options(), 'PostToolUseFailure'),
      postToolUseFailure('Read', {}, SECRET_OUTPUT, { tool_use_id: 'toolu_unknown' })
    );
    expect(output).toMatchObject({ continue: false });
    expect(stopReasonOf(output)).toBeDefined();
    expect(contextOf(output)).toEqual(expect.stringContaining('could not be recorded'));
    expect(recordRequests(harness)[0]?.body).toMatchObject({
      degraded: { reason: 'ran_ungated' },
      outcome: { status: 'failed', error: 'tool_failed' },
    });
    expect(JSON.stringify(recordRequests(harness))).not.toContain(SECRET_OUTPUT);
  });

  it('does not stop the session for a repeated event of a call already recorded', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    const options = await allowed(harness);
    const record = recordHookOf(options);
    expect(await run(record, postToolUse('Read', {}, 'out'))).toEqual({});
    // Neither the same event nor the other event for the same id stops the session or writes again.
    expect(await run(record, postToolUse('Read', {}, 'out'))).toEqual({});
    expect(
      await run(recordHookOf(options, 'PostToolUseFailure'), postToolUseFailure('Read', {}, 'e'))
    ).toEqual({});
    expect(recordRequests(harness)).toHaveLength(1);
    expect(failures).toHaveLength(0);
  });

  it('remembers only the newest 10000 recorded calls', async () => {
    const harness = await createHarness();
    const call = { toolRef: 'mcp:tracker:search', policy: undefined, enforced: true } as const;
    for (let index = 0; index < 10_001; index += 1) {
      harness.governance.remember(`id-${String(index)}`, call);
      harness.governance.forget(`id-${String(index)}`);
    }
    expect(harness.governance.wasRecorded('id-0')).toBe(false);
    expect(harness.governance.wasRecorded('id-1')).toBe(true);
    expect(harness.governance.wasRecorded('id-10000')).toBe(true);
  });

  it('is not marked recorded by a record that failed, so the call can still be retried', async () => {
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: () => undefined,
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    expect(harness.governance.wasRecorded('toolu_01')).toBe(false);
    expect(harness.governance.decided('toolu_01')).toBeDefined();
  });

  it('reports ran_ungated for a failed call too', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    await run(
      recordHookOf(harness.options()),
      postToolUseFailure('Read', {}, 'boom', { tool_use_id: 'toolu_unknown' })
    );
    expect(failures.map((error) => error.code)).toEqual(['ran_ungated']);
  });

  it('is not made up from a call another governance object allowed', async () => {
    const harness = await createHarness();
    await allowed(harness);
    const other = harness.anotherGovernance({ onRecordFailure: () => undefined });
    const output = await run(createRecordHook(other), postToolUse('Read', {}, 'out'));
    // No allow is made up: the record is the degraded one, under the default tool_ref scheme, and the session stops.
    expect(recordRequests(harness)).toHaveLength(1);
    expect(recordRequests(harness)[0]?.body).toMatchObject({
      tool_ref: 'tool:claude-code:read',
      degraded: { reason: 'ran_ungated' },
    });
    expect(recordRequests(harness)[0]?.body).not.toHaveProperty('policy');
    expect(output).toMatchObject({ continue: false });
  });

  it('remembers nothing for an allow that carries an approval handle, which the decide hook denies', async () => {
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
    const denied = await run(hookOf(harness.options()), preToolUse('Read', {}));
    expect(denialCodeOf(denied)).toBe('not_locally_executable');
    // The denial came after the decision was read: nothing may have been remembered before it.
    expect(harness.governance.decided('toolu_01')).toBeUndefined();
  });

  it('is not made up for a call the decide hook denied', async () => {
    const failures: GovernanceError[] = [];
    const harness = await createHarness({ onRecordFailure: (error) => failures.push(error) });
    const options = harness.options();
    await run(hookOf(options), preToolUse('Bash', { command: 'ls' }));
    const output = await run(recordHookOf(options), postToolUse('Bash', {}, 'out'));
    // Only the degraded record: no decision was remembered for the denied call, and none is invented.
    expect(recordRequests(harness)).toHaveLength(1);
    expect(recordRequests(harness)[0]?.body).toMatchObject({
      degraded: { reason: 'ran_ungated' },
    });
    expect(output).toMatchObject({ continue: false });
    expect(failures.map((error) => error.code)).toEqual(['ran_ungated']);
  });
});

describe('where a record failure is reported', () => {
  it('goes to onError when there is no onRecordFailure', async () => {
    const reported: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onError: (error) => reported.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    expect(reported.map((e) => e.code)).toEqual(['record_failed']);
  });

  it('goes to onRecordFailure and not to onError when both are set', async () => {
    const reported: GovernanceError[] = [];
    const recorded: GovernanceError[] = [];
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onError: (error) => reported.push(error),
      onRecordFailure: (error) => recorded.push(error),
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    expect(recorded).toHaveLength(1);
    expect(reported).toHaveLength(0);
  });

  it('never breaks the call when the callback throws', async () => {
    const harness = await createHarness({
      recordRetry: { attempts: 1 },
      onRecordFailure: () => {
        throw new Error('callback bug');
      },
    });
    const options = await allowed(harness);
    harness.intercept = (request) =>
      new URL(request.url).pathname === '/v1/records' ? problem(403, 'forbidden') : undefined;
    const output = await run(recordHookOf(options), postToolUse('Read', {}, 'out'));
    expect(updatedOutputOf(output)).toBeDefined();
  });
});

describe('the record hook and the options', () => {
  it('throws, so onFailure block applies, for an input of another event', async () => {
    const harness = await createHarness();
    await expect(
      run(createRecordHook(harness.governance), preToolUse('Read', {}))
    ).rejects.toMatchObject({ code: 'invalid_option' });
  });

  it('is listed after the caller-supplied hooks of the same events, which stay (list order only)', async () => {
    const harness = await createHarness();
    const mine = { hooks: [() => Promise.resolve({})] };
    const options = harness.options({
      hooks: { PostToolUse: [mine], PostToolUseFailure: [mine] },
    });
    expect(options.hooks?.PostToolUse).toHaveLength(2);
    expect(options.hooks?.PostToolUse?.[0]).toBe(mine);
    expect(options.hooks?.PostToolUseFailure?.[0]).toBe(mine);
    // The adapter's hook is the last one: the helper finds it, and it records.
    await allowed(harness);
    expect(await run(recordHookOf(options), postToolUse('Read', {}, 'out'))).toEqual({});
  });
});

describe('the remembered calls', () => {
  it('forget the oldest once 10000 are held, and a repeat of a call keeps only its newest', () => {
    const call = { toolRef: 'mcp:tracker:search', policy: undefined, enforced: true } as const;
    return createHarness().then((harness) => {
      const { governance } = harness;
      for (let index = 0; index < 10_000; index += 1)
        governance.remember(`id-${String(index)}`, call);
      expect(governance.decided('id-0')).toBeDefined();
      governance.remember('id-10000', call);
      expect(governance.decided('id-0')).toBeUndefined();
      expect(governance.decided('id-1')).toBeDefined();
      expect(governance.decided('id-10000')).toBeDefined();
    });
  });
});

describe('the record options are validated at construction', () => {
  it.each([
    ['attempts: 0', { attempts: 0 }],
    ['attempts: 1.5', { attempts: 1.5 }],
    ['attempts: NaN', { attempts: Number.NaN }],
    ['backoffMs: -1', { backoffMs: -1 }],
    ['maxBackoffMs: Infinity', { maxBackoffMs: Number.POSITIVE_INFINITY }],
  ])('refuses recordRetry %s', async (_name, recordRetry) => {
    const harness = await createHarness();
    expect(thrownCode(() => harness.anotherGovernance({ recordRetry }))).toBe('invalid_option');
  });

  it('refuses an onRecordFailure that is not a function', async () => {
    const harness = await createHarness();
    expect(
      thrownCode(() =>
        harness.anotherGovernance({ onRecordFailure: 'tell-model' as unknown as () => void })
      )
    ).toBe('invalid_option');
  });
});

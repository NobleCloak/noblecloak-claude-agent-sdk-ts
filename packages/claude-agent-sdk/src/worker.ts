/**
 * `waitAndResume` for scripts and `runResumer` for deployments: both end in `resumeApproval`. The worker follows
 * the shape of the LangGraph adapter's worker: it authenticates as the principal that created the approvals
 * (only that principal reads an approval's continuation), lists and streams with `created_by=me`, reconciles the
 * approvals approved while it was not listening (the stream has no replay) at start and on an interval, and
 * handles each approval once per process.
 */
import type { Approval } from '@noblecloak/client/governance-api';

import { EARLY_ANSWER_MS, EARLY_ANSWER_PAUSE_MS } from './approval.js';
import { GovernanceError, messageOf } from './errors.js';
import { resumeApproval } from './resume.js';
import type { ResumeOptions, ResumeOutcome } from './resume.js';

export interface WaitOptions extends ResumeOptions {
  /** Seconds of each long poll, 1 to 55. Default 30. */
  readonly pollSeconds?: number;
  /** Ends the wait by throwing its reason; once the approval is read, an aborted one answers `stopped` (see `ResumeOptions.signal`). */
  readonly signal?: AbortSignal;
}

const isPrincipalFailure = (error: unknown): boolean =>
  error instanceof GovernanceError &&
  (error.code === 'principal_mismatch' || error.code === 'principal_unavailable');

/** Whether the signal has been aborted since the last time it was read. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

/** A failure of a `/v1` call that threw, as the adapter's own error; one that already is stays as it is (a failed principal check included). */
const apiFailure = (what: string, error: unknown): GovernanceError =>
  error instanceof GovernanceError
    ? error
    : new GovernanceError('api_error', `${what} failed: ${messageOf(error)}`, { cause: error });

/**
 * For scripts: long-polls the approval with `waitApproval` until it leaves `pending` (an `escalated` answer is
 * still `pending` and not final), then resumes it with `resumeApproval`, and returns that outcome. A long poll that
 * answers `pending` at once (a deployment or proxy that does not hold it) is followed by a short pause, not by
 * another request at once.
 *
 * Throws what `resumeApproval` throws, and `api_error` when the wait is refused or fails; an aborted `signal`
 * throws its reason.
 */
export async function waitAndResume(
  approvalId: string,
  options: WaitOptions
): Promise<ResumeOutcome> {
  const seconds = Math.min(Math.max(Math.trunc(options.pollSeconds ?? 30), 1), 55);
  const pause = options.signal ?? new AbortController().signal;
  for (;;) {
    options.signal?.throwIfAborted();
    const askedAt = Date.now();
    let waited;
    try {
      waited = await options.governance.api.waitApproval(approvalId, seconds, options.signal);
    } catch (error) {
      options.signal?.throwIfAborted();
      throw apiFailure(`Waiting for ${approvalId}`, error);
    }
    if (!waited.ok) {
      throw new GovernanceError(
        waited.problem.status === 403 ? 'not_owner' : 'api_error',
        `Waiting for ${approvalId} answered ${String(waited.problem.status)} ${waited.problem.code}`
      );
    }
    if (waited.data.state !== 'pending') break;
    // A long poll that answers `pending` at once is not holding: the next one waits before it asks (the abort
    // of `signal` ends the pause, and the loop then throws it).
    if (Date.now() - askedAt < EARLY_ANSWER_MS) await delay(EARLY_ANSWER_PAUSE_MS, pause);
  }
  return resumeApproval(approvalId, options);
}

export interface ResumerOptions extends Omit<ResumeOptions, 'signal'> {
  /**
   * The id of the principal this worker must run as: the one that created the approvals. The `sub` of the token
   * the last request used is compared with it at start-up (after the capabilities read), after each page of the
   * listing, after each stream reopen and after each approval the worker handles (not before every request, so a
   * request, those of a resumed session included, can go out with a wrong token first); a
   * different one rejects `runResumer` at start-up with `principal_mismatch` (`principal_unavailable` for a token
   * with no readable `sub`), and later stops the running worker (`onFatal`, `failed`). To refuse a wrong token
   * before the request is sent, set `expectedPrincipal` on `createGovernance` as well.
   */
  readonly expectedPrincipal?: string;
  /**
   * Called once when start-up has succeeded, with the principal the worker runs as (the `sub` of its access
   * token; undefined when the token carries none). Without it the principal is logged once with `console.info`.
   */
  readonly onReady?: (ready: { readonly principal: string | undefined }) => void;
  /** Called with a failure of one approval, or of the stream. The loop goes on. */
  readonly onError?: (error: GovernanceError, approvalId?: string) => void;
  /**
   * Called once, with the failure, when the worker stops itself because it cannot work: the principal check
   * failed, or the approvals it lists as its own are refused (`not_owner`) before a session started or an
   * approval was handled to an outcome. Start-up
   * failures are not reported here: `runResumer` rejects. The worker never restarts itself. Not called for a
   * worker stopped by `stop()`.
   */
  readonly onFatal?: (error: GovernanceError) => void;
  /**
   * Called after an approval was handled with an outcome that ended it: `resumed`, `not_retried`, `unconfirmed`
   * or `unresumable`.
   */
  readonly onResumed?: (approvalId: string, outcome: ResumeOutcome) => void;
  /** First wait before a stream reconnect, doubling to `maxBackoffMs`. Default 500. */
  readonly backoffMs?: number;
  /** Longest wait before a stream reconnect. Default 30000. */
  readonly maxBackoffMs?: number;
  /** How long a stream has to stay open (or deliver an event) before the reconnect backoff starts over. Default 10000. */
  readonly streamStableMs?: number;
  /** How often to reconcile while the stream is open, in milliseconds; 0 turns it off. Default 30000. */
  readonly reconcileIntervalMs?: number;
  /**
   * Approvals resolved longer ago than this are not reconciled (an approval with no resolution time counts from its
   * expiry, then from its creation). The listing is newest-created first and is read back a further `maxAgeMs`
   * (an approval can wait that long for its answer), so one created up to twice this long ago is still found when
   * it was answered inside the window. Default seven days.
   */
  readonly maxAgeMs?: number;
}

export interface ResumerHandle {
  /**
   * Stops following the stream and waits for the sessions in flight to finish. It starts no further session: an
   * approval whose session had not started (not yet listed, or still being read) is left approved (a later worker
   * picks it up). A session whose turn has started runs to its end.
   */
  stop(): Promise<void>;
  /**
   * Resolves with the failure when the worker stopped itself because it cannot work. It never resolves for a
   * worker stopped by `stop()`. The same failure is handed to `onFatal`.
   */
  readonly failed: Promise<GovernanceError>;
}

/** Failures that are about the deployment's answer of the moment, not about the approval: looked at again later. */
const TRANSIENT = new Set(['api_error']);

/** The outcomes that show the worker read the continuation of an approval it lists as its own. */
const SHOWED_CONTINUATION = new Set([
  'resumed',
  'not_retried',
  'unconfirmed',
  'busy',
  'unresumable',
]);

/** The outcomes `onResumed` reports. */
const REPORTED = new Set(['resumed', 'not_retried', 'unconfirmed', 'unresumable']);

/** Releases the connection of a stream body that is not going to be read (again). Never throws. */
const discard = (body: ReadableStream<Uint8Array>): void => {
  if (body.locked) return;
  void body.cancel().catch(() => undefined);
};

/** Reads the data of every `approval.updated` event of an SSE body. */
async function* events(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onBadFrame: (data: string) => void
): AsyncGenerator {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const abort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  // A stop that came before the listener existed would otherwise leave the read waiting for ever.
  if (signal.aborted) abort();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf('\n\n');
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trim());
        }
        if (event !== 'approval.updated' || data.length === 0) continue;
        try {
          yield JSON.parse(data.join('\n')) as unknown;
        } catch {
          // A frame that is not JSON is not an event: it is dropped, and reported.
          onBadFrame(data.join('\n').slice(0, 200));
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The worker: it resumes the sessions whose approvals were approved. It rejects at start-up when the principal
 * is not the expected one, the deployment cannot be read, the stream cannot be opened, or an approval it lists
 * as its own is refused (`not_owner`, while no session has started yet). A rejection waits for the catch-up
 * sessions that had already started to end (the caller has no handle to stop them). A worker that stops itself
 * while running calls `onFatal` and resolves `failed`. One approval's failure never stops the loop.
 *
 * A resumed session is a model turn, so the sessions run in the background, one per approval and in parallel
 * (two approvals of one session are not: the second is `busy`). `runResumer` resolves, and a reconcile ends, once
 * the listing is read and each approval's checks before its session are done, not when the sessions end;
 * `stop()` waits for them. The worker does not cap how many sessions run at once.
 *
 * Each approval is handled once per process: any outcome but `busy` (another resume holds its session) and
 * `waiting` (the approval is not approved) ends it, and so does a failure other than `api_error` and
 * `not_owner`; the two that stay open are looked at again. (`stopped`, which only a `stop()` before the session
 * started causes, ends it too: the worker is done, and the approval stays approved for a later worker.) An approval the
 * session did not retry (`not_retried`) is never prompted again by this process.
 */
export async function runResumer(options: ResumerOptions): Promise<ResumerHandle> {
  const { governance } = options;
  const controller = new AbortController();
  const { signal } = controller;
  const inflight = new Map<string, Promise<void>>();
  // Approvals this process is done with, and when: bounded by `maxAgeMs`, past which nothing reconciles them.
  const settled = new Map<string, number>();
  const background = new Set<Promise<unknown>>();
  // Whether anything has shown that this principal reads the continuations of the approvals it lists: a session
  // started (its continuation was read) or an approval was handled to an outcome. Until then a `not_owner`
  // answer means the worker is mis-set, and it stops rather than run unable to do its job.
  let ownershipConfirmed = false;
  let fatalRaised = false;
  const hasFailed = (): boolean => fatalRaised;
  let fail!: (error: GovernanceError) => void;
  const failed = new Promise<GovernanceError>((resolve) => {
    fail = resolve;
  });
  const maxAge = options.maxAgeMs ?? 7 * 24 * 3600 * 1000;

  const stopFatally = (error: GovernanceError): void => {
    if (fatalRaised) return;
    fatalRaised = true;
    controller.abort();
    fail(error);
    try {
      options.onFatal?.(error);
    } catch {
      // The builder's callback is not ours to propagate.
    }
  };
  const report = (error: GovernanceError, approvalId?: string): void => {
    if (options.onError === undefined) governance.report(error);
    else {
      try {
        options.onError(error, approvalId);
      } catch {
        // The builder's callback is not ours to propagate.
      }
    }
  };

  /** Throws unless the principal of the last request's token is the expected one. */
  const assertPrincipal = (): void => {
    const expected = options.expectedPrincipal;
    if (expected === undefined) return;
    const actual = governance.principal;
    if (actual === undefined) {
      throw new GovernanceError(
        'principal_unavailable',
        `expectedPrincipal is ${JSON.stringify(expected)}, but the access token carries no readable sub claim.`
      );
    }
    if (actual !== expected) {
      throw new GovernanceError(
        'principal_mismatch',
        `This worker runs as principal ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}.`
      );
    }
  };

  const settle = (approvalId: string): void => {
    const now = Date.now();
    for (const [id, at] of settled) if (now - at > maxAge) settled.delete(id);
    settled.set(approvalId, now);
  };

  // Approvals that answered `busy` (another resume held their session), looked at again when a run ends; the
  // reconcile finds them too, so this is what keeps them from waiting for it (or for ever without one).
  const deferred = new Set<string>();
  const retryDeferred = (): void => {
    for (const id of [...deferred]) {
      deferred.delete(id);
      void spawn(id, false);
    }
  };

  /**
   * Handles one approval. With `failFast`, a `not_owner` or principal failure found before the session started
   * rejects the returned promise; `onStarted` is called when the session starts.
   */
  const process = (
    approvalId: string,
    failFast: boolean,
    onStarted?: () => void
  ): Promise<void> => {
    // A worker that was stopped (by `stop()` or by itself) starts no session: each one is a model turn.
    if (isAborted(signal) || hasFailed() || settled.has(approvalId)) return Promise.resolve();
    const running = inflight.get(approvalId);
    if (running !== undefined) return running;
    const work = (async (): Promise<void> => {
      let begun = false;
      const hasBegun = (): boolean => begun;
      let busy = false;
      try {
        const outcome = await resumeApproval(approvalId, {
          ...options,
          // A stop that lands while the approval is being read still keeps the session from starting.
          signal,
          onSessionStart: (sessionId) => {
            begun = true;
            // The session starts only after the continuation was read, which only the creating principal sees.
            ownershipConfirmed = true;
            onStarted?.();
            options.onSessionStart?.(sessionId);
          },
        });
        assertPrincipal();
        if (SHOWED_CONTINUATION.has(outcome.status)) ownershipConfirmed = true;
        if (outcome.status !== 'busy' && outcome.status !== 'waiting') settle(approvalId);
        if (outcome.status === 'busy') {
          busy = true;
          deferred.add(approvalId);
        }
        if (REPORTED.has(outcome.status)) {
          try {
            options.onResumed?.(approvalId, outcome);
          } catch {
            // The builder's callback is not ours to propagate.
          }
        }
      } catch (error) {
        const typed =
          error instanceof GovernanceError
            ? error
            : new GovernanceError(
                'resume_failed',
                `Resuming ${approvalId} failed: ${messageOf(error)}`,
                {
                  cause: error,
                }
              );
        if (
          failFast &&
          !hasBegun() &&
          ((typed.code === 'not_owner' && !ownershipConfirmed) || isPrincipalFailure(typed))
        ) {
          throw typed;
        }
        // `not_owner` is never settled: it is a fact about this process, not about the approval, and it is
        // said again at every look until the principal is fixed.
        if (!TRANSIENT.has(typed.code) && typed.code !== 'not_owner') settle(approvalId);
        report(typed, approvalId);
        if (isPrincipalFailure(typed)) stopFatally(typed);
        else if (typed.code === 'not_owner' && !ownershipConfirmed) stopFatally(typed);
      } finally {
        inflight.delete(approvalId);
        // A session that ran has ended, so a `busy` approval may be able to run now. A `busy` answer does not
        // look again itself: only a run that ended does, so busy approvals never loop.
        if (!busy) retryDeferred();
      }
    })();
    inflight.set(approvalId, work);
    return work;
  };

  /** `process`, tracked so that `stop()` waits for it. The caller sees a rejection only through the returned promise. */
  const spawn = (approvalId: string, failFast: boolean, onStarted?: () => void): Promise<void> => {
    const work = process(approvalId, failFast, onStarted);
    background.add(work);
    const forget = (): void => {
      background.delete(work);
    };
    work.then(forget, forget);
    return work;
  };

  let reconciling: Promise<void> | undefined;
  const reconcile = (failFast: boolean): Promise<void> => {
    reconciling ??= (async () => {
      try {
        const cutoff = Date.now() - maxAge;
        let cursor: string | undefined;
        for (;;) {
          if (isAborted(signal)) break;
          let page;
          try {
            page = await governance.api.listApprovals('approved', cursor);
          } catch (error) {
            throw apiFailure('Listing approved approvals', error);
          }
          assertPrincipal();
          if (!page.ok) {
            throw new GovernanceError(
              'api_error',
              `Listing approved approvals answered ${String(page.problem.status)} ${page.problem.code}`
            );
          }
          let reachedOld = false;
          for (const row of page.data.rows) {
            if (isAborted(signal)) break;
            // The list is newest-created first. An approval can wait as long as `maxAge` for its answer, so the
            // listing is read back that much further than the resolutions that count.
            if (Date.parse(row.created_at) < cutoff - maxAge) {
              reachedOld = true;
              break;
            }
            if (Date.parse(row.resolved_at ?? row.expires_at ?? row.created_at) < cutoff) continue;
            // The list has no filter on the continuation's kind: it is applied here.
            if (row.continuation_kind !== 'claude_agent_sdk') continue;
            // One that is being handled (the stream found it) is not waited for.
            if (inflight.has(row.id) || settled.has(row.id)) continue;
            // The session runs in the background (it is a model turn: minutes). At start-up only the checks
            // that can refuse the worker are waited for: the first answer of each approval (`not_owner`, the
            // principal), up to the moment its session starts.
            let started!: () => void;
            const begun = new Promise<void>((resolve) => {
              started = resolve;
            });
            const work = spawn(row.id, failFast, started);
            if (failFast) await Promise.race([work, begun]);
          }
          if (reachedOld || page.data.next === null || isAborted(signal)) break;
          cursor = page.data.next;
        }
      } finally {
        reconciling = undefined;
      }
    })();
    return reconciling;
  };

  // Whether the stream being followed has delivered an event (see `streamStableMs`).
  let delivered = false;
  const hasDelivered = (): boolean => delivered;
  const follow = async (body: ReadableStream<Uint8Array>): Promise<void> => {
    for await (const event of events(body, signal, (frame) => {
      report(
        new GovernanceError(
          'api_error',
          `An approval.updated frame was not JSON and was dropped: ${frame}`
        )
      );
    })) {
      delivered = true;
      if (!isRecord(event)) continue;
      const approval = event as Partial<Approval>;
      if (
        typeof approval.id === 'string' &&
        approval.continuation_kind === 'claude_agent_sdk' &&
        approval.state === 'approved'
      ) {
        void spawn(approval.id, false);
      }
    }
  };

  // Start-up: the deployment must answer with the expected principal's token, the stream must open, and the
  // catch-up must read.
  try {
    const capabilities = await governance.api.capabilities();
    if (!capabilities.ok) {
      throw new GovernanceError(
        'api_error',
        `GET /v1/capabilities answered ${String(capabilities.problem.status)} ${capabilities.problem.code}`
      );
    }
  } catch (error) {
    throw apiFailure('Reading the deployment capabilities', error);
  }
  assertPrincipal();
  let body: ReadableStream<Uint8Array>;
  try {
    body = await governance.api.stream(signal);
  } catch (error) {
    throw apiFailure('Opening the approval stream', error);
  }
  try {
    await reconcile(true);
  } catch (error) {
    discard(body);
    controller.abort();
    // A catch-up session that had started runs on in the background, and the caller gets no handle to stop it:
    // the rejection waits for those sessions to end.
    await Promise.allSettled([...background]);
    throw error;
  }
  const principal = governance.principal;
  try {
    if (options.onReady !== undefined) options.onReady({ principal });
    else
      console.info(
        `[@noblecloak/claude-agent-sdk] resumer started as principal ${principal ?? '(unknown)'}; it resumes only the approvals this principal created.`
      );
  } catch {
    // The builder's callback is not ours to propagate.
  }

  const interval = options.reconcileIntervalMs ?? 30_000;
  const timer =
    interval > 0
      ? setInterval(() => {
          void reconcile(false).catch((error: unknown) => {
            if (isPrincipalFailure(error)) {
              stopFatally(apiFailure('Reconciling', error));
              return;
            }
            report(apiFailure('Reconciling', error));
          });
        }, interval)
      : undefined;
  timer?.unref();

  const loop = (async (): Promise<void> => {
    const base = options.backoffMs ?? 500;
    const ceiling = options.maxBackoffMs ?? 30_000;
    const stableMs = options.streamStableMs ?? 10_000;
    let wait = base;
    let first = true;
    while (!isAborted(signal)) {
      let openedAt: number | undefined;
      try {
        if (!first) {
          const next = await governance.api.stream(signal);
          try {
            assertPrincipal();
            await reconcile(false);
          } catch (error) {
            // The new stream is not followed: release it before the loop opens another.
            discard(next);
            throw error;
          }
          body = next;
        }
        first = false;
        openedAt = Date.now();
        delivered = false;
        await follow(body);
      } catch (error) {
        if (isAborted(signal)) break;
        if (isPrincipalFailure(error)) {
          stopFatally(apiFailure('The approval stream', error));
          break;
        }
        report(apiFailure('The approval stream', error));
        first = false;
      }
      if (isAborted(signal)) break;
      // Opening the stream is not a recovery: only a stream that stayed open, or carried an event, is.
      if (openedAt !== undefined && (hasDelivered() || Date.now() - openedAt >= stableMs)) {
        wait = base;
      }
      await delay(wait, signal);
      wait = Math.min(wait * 2, ceiling);
    }
  })();

  return {
    failed,
    async stop(): Promise<void> {
      controller.abort();
      if (timer !== undefined) clearInterval(timer);
      await loop;
      await Promise.allSettled([...background, ...inflight.values(), reconciling]);
    },
  };
}

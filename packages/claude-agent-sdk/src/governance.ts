/** The shared state of one adapter: the `/v1` client and the callbacks the caller wired in. */
import type { ModuleApiClient, ResumptionReplayGuard } from '@noblecloak/client';
import { GovernanceApi } from '@noblecloak/client/governance-api';

import { GovernanceError, messageOf } from './errors.js';

/** What a call that needs approval does when the deployment cannot route one. */
export type WhenUnroutable = 'deny' | 'ask-locally';

/** How an outcome record is retried; see `GovernanceOptions.recordRetry`. */
export interface RecordRetry {
  /** The most attempts, the first included. Default 4. */
  readonly attempts?: number;
  /** The wait before the second attempt in milliseconds; each wait doubles. Default 500. */
  readonly backoffMs?: number;
  /** The longest wait between two attempts in milliseconds. Default 5000. */
  readonly maxBackoffMs?: number;
}

/**
 * What the decide hook remembers of a call it allowed, until the record hook writes the call's outcome. Ids
 * only: no arguments, no output.
 */
export interface DecidedCall {
  readonly toolRef: string;
  readonly policy: { readonly id: string; readonly version: number } | undefined;
  /** `false` when the deployment observed the decision and did not enforce it. */
  readonly enforced: boolean;
  /**
   * The approval the call was allowed by: set when the decision was `step_up` and the hook consumed its approval
   * inside the inline wait. The record then carries `decision: 'step_up'` and this `approval_id`, which makes it
   * the approval's outcome record.
   */
  readonly approvalId?: string | undefined;
}

/** The most allowed calls remembered at once; the oldest is forgotten first (a call whose outcome never arrives). */
const MAX_REMEMBERED_CALLS = 10_000;

export interface GovernanceOptions {
  /** The origin of the module API, for example `https://govern.example.com`. */
  readonly baseUrl: string;
  /** Returns the service principal's access token. Called for every request. */
  readonly getToken: () => string | Promise<string>;
  /** A fetch implementation. Defaults to the global one. */
  readonly fetch?: typeof globalThis.fetch;
  /** A client to use instead of one built from `baseUrl`, `getToken` and `fetch`. */
  readonly client?: ModuleApiClient;
  /**
   * The id of the principal this process must run as. When set, the `sub` of the access token is compared with
   * it on every token the adapter obtains from `getToken` before the token is sent. A different `sub` denies
   * the call it was fetched for with `principal_mismatch`; a token whose `sub` cannot be read denies it with
   * `principal_unavailable`. Not accepted together with `client`, which obtains its own tokens (the pair is
   * refused with `invalid_option`). Nothing but the `sub` is read. When unset, nothing is compared.
   */
  readonly expectedPrincipal?: string;
  /**
   * Called with the failures the adapter reports and does not throw: the `plugin_double_gate` warning, and the
   * `tool_refs_failed` and `arguments_changed` errors, and the `record_failed` and `ran_ungated` errors when
   * `onRecordFailure` is not set. Without it the report goes to `console.error`. A
   * callback that throws never breaks the caller.
   */
  readonly onError?: (error: GovernanceError) => void;
  /**
   * Called, once per tool call, when the outcome record of a call that ran cannot be written after the retries
   * (see `recordRetry`) (code `record_failed`), or when no allow decision is remembered for the call (code
   * `ran_ungated`: it ran without this gate, or its decision was dropped; the hook also stops the session). The record hook answers with the withhold of the call's result whether or not this is set (`createRecordHook` says when Claude Code does not apply it). Without it the
   * failure goes to `onError`, or to `console.error`. A callback that throws never breaks the caller.
   */
  readonly onRecordFailure?: (error: GovernanceError) => void;
  /**
   * How an outcome record that cannot be written is retried before `onRecordFailure` applies. Every attempt
   * of one tool call carries the same Idempotency-Key. Defaults: 4 attempts, waiting 500 ms and doubling, and
   * never more than `maxBackoffMs` between two attempts. The record hook's deadline (`createRecordHook`'s
   * `deadlineMs`) ends the attempts and the waits early.
   */
  readonly recordRetry?: RecordRetry;
  /**
   * What a call that needs approval does when the deployment cannot route one. Default `'deny'`. The value is
   * validated and kept here, and nothing acts on it yet: every call that needs approval is denied or paused the
   * same way, whichever value is set (`'ask-locally'` has no local prompt to fall back to in v1).
   */
  readonly whenUnroutable?: WhenUnroutable;
}

/**
 * The principal an access token names: the `sub` claim of a JWT. The module API (contract v1) has no route
 * that echoes the caller's identity, so this is read from the token the caller sends. Undefined for a token
 * that is not a JWT with a non-empty string `sub`.
 */
export function principalOfToken(token: string): string | undefined {
  const segment = token.split('.')[1];
  if (segment === undefined) return undefined;
  try {
    const payload: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
      )
    );
    const sub =
      typeof payload === 'object' && payload !== null
        ? (payload as Record<string, unknown>).sub
        : undefined;
    return typeof sub === 'string' && sub !== '' ? sub : undefined;
  } catch {
    return undefined;
  }
}

/** Throws `principal_unavailable` or `principal_mismatch` unless `actual` is `expected`. */
function comparePrincipal(actual: string | undefined, expected: string): void {
  if (actual === undefined) {
    throw new GovernanceError(
      'principal_unavailable',
      `expectedPrincipal is ${JSON.stringify(expected)}, but the access token carries no readable sub claim, so the principal this process runs as cannot be checked.`
    );
  }
  if (actual !== expected) {
    throw new GovernanceError(
      'principal_mismatch',
      `This process runs as principal ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}.`
    );
  }
}

/**
 * The replay guard of one adapter: `firstUse` records a key and answers true the first time, like the client's
 * `InMemoryReplayGuard` (keys are forgotten once their expiry passes), and `release` forgets a key, for a use
 * that is known to have sent nothing to the deployment. Only `redeemApproval` releases, and only for such a use.
 */
export class ReleasableReplayGuard implements ResumptionReplayGuard {
  readonly #seen = new Map<string, number>();

  firstUse(key: string, expiresAt: Date): boolean {
    const now = Date.now();
    for (const [seen, until] of this.#seen) {
      if (until <= now) this.#seen.delete(seen);
    }
    if (this.#seen.has(key)) return false;
    this.#seen.set(key, expiresAt.getTime());
    return true;
  }

  /** Forgets `key`, so its next `firstUse` answers true. */
  release(key: string): void {
    this.#seen.delete(key);
  }
}

export class Governance {
  readonly api: GovernanceApi;
  readonly whenUnroutable: WhenUnroutable;
  readonly recordRetry: Required<RecordRetry>;
  /**
   * The approvals whose Resumption this process has verified and found to echo the call, by approval id, so one
   * Resumption is never acted on twice, a `/consume` whose outcome is unknown included. A use that is known to
   * have sent no `/consume` (see `sentNothing`) or that the deployment answered 429 is released. In memory and
   * per process; single use is the deployment's `/consume`.
   */
  readonly replayGuard = new ReleasableReplayGuard();
  /** The `sub` of the access token the last request used; undefined before the first request, or when the token carries none. */
  #principal: string | undefined;
  /** The values the caller's `getToken` threw: a request whose token could not be obtained was never sent. */
  readonly #tokenFailures = new WeakSet();
  readonly #onError: ((error: GovernanceError) => void) | undefined;
  readonly #onRecordFailure: ((error: GovernanceError) => void) | undefined;
  /** The allowed calls whose outcome is not yet recorded, by `tool_use_id`, oldest first. In memory only. */
  readonly #decided = new Map<string, DecidedCall>();
  /** The `tool_use_id`s whose outcome was recorded, oldest first; bounded like `#decided`. */
  readonly #recorded = new Set<string>();

  constructor(options: GovernanceOptions) {
    const whenUnroutable = options.whenUnroutable ?? 'deny';
    // A JavaScript caller can pass anything: refuse it now, not when a call first needs approval.
    if (!['deny', 'ask-locally'].includes(whenUnroutable)) {
      throw new GovernanceError('invalid_option', "whenUnroutable must be 'deny' or 'ask-locally'");
    }
    this.whenUnroutable = whenUnroutable;
    if (options.onRecordFailure !== undefined && typeof options.onRecordFailure !== 'function') {
      throw new GovernanceError('invalid_option', 'onRecordFailure must be a function');
    }
    const retry = options.recordRetry ?? {};
    const attempts = retry.attempts ?? 4;
    const backoffMs = retry.backoffMs ?? 500;
    const maxBackoffMs = retry.maxBackoffMs ?? 5000;
    if (!Number.isInteger(attempts) || attempts < 1) {
      throw new GovernanceError(
        'invalid_option',
        'recordRetry.attempts must be an integer of 1 or more'
      );
    }
    if (
      !Number.isFinite(backoffMs) ||
      backoffMs < 0 ||
      !Number.isFinite(maxBackoffMs) ||
      maxBackoffMs < 0
    ) {
      throw new GovernanceError(
        'invalid_option',
        'recordRetry.backoffMs and recordRetry.maxBackoffMs must be numbers of 0 or more'
      );
    }
    this.recordRetry = { attempts, backoffMs, maxBackoffMs };
    this.#onRecordFailure = options.onRecordFailure;
    const expected = options.expectedPrincipal;
    // An injected client obtains its own tokens, and `GovernanceApi` then never calls `getToken`, so the
    // comparison below would never run: refuse the pair instead of skipping the check without a word.
    if (expected !== undefined && options.client !== undefined) {
      throw new GovernanceError(
        'invalid_option',
        'expectedPrincipal cannot be combined with client: an injected client obtains its own tokens, so the principal check would never run. Drop the client and pass baseUrl, getToken and fetch, or drop expectedPrincipal.'
      );
    }
    // Every token the adapter sends passes through here, so no call site can skip the comparison.
    const checkedGetToken = async (): Promise<string> => {
      let token: string;
      try {
        token = await options.getToken();
      } catch (error) {
        // Remember it: the client wraps it as `unreachable`, which `sentNothing` must tell from a lost request.
        const thrown = error instanceof Error ? error : new Error(String(error));
        this.#tokenFailures.add(thrown);
        throw thrown;
      }
      const principal = principalOfToken(token);
      this.#principal = principal;
      if (expected !== undefined) comparePrincipal(principal, expected);
      return token;
    };
    this.api = new GovernanceApi({
      baseUrl: options.baseUrl,
      getToken: checkedGetToken,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.client === undefined ? {} : { client: options.client }),
      // The principal check's failure is the caller's to see as itself, not an `unreachable`.
      isPassThrough: (error) => error instanceof GovernanceError,
    });
    this.#onError = options.onError;
  }

  /**
   * The principal the adapter last obtained a token for (its `sub`), for `runResumer`'s `onReady`. Undefined
   * before any request was sent, when the token is not a JWT with a `sub`, and always with an injected `client`
   * (which obtains its own tokens).
   */
  get principal(): string | undefined {
    return this.#principal;
  }

  /**
   * Whether `error`, thrown by a `/v1` call, shows that the request never left: the principal check refused the
   * token, or `getToken` threw. Any other failure (a network error, a 5xx, an abort) may have come after the
   * request was sent.
   */
  sentNothing(error: unknown): boolean {
    if (
      error instanceof GovernanceError &&
      (error.code === 'principal_mismatch' || error.code === 'principal_unavailable')
    ) {
      return true;
    }
    return [error, error instanceof Error ? error.cause : undefined].some(
      (candidate) => candidate instanceof Object && this.#tokenFailures.has(candidate)
    );
  }

  /** Remembers that the decide hook allowed the call `toolUseId`, so the record hook can link its outcome to that decision. */
  remember(toolUseId: string, call: DecidedCall): void {
    this.#decided.delete(toolUseId);
    this.#decided.set(toolUseId, call);
    if (this.#decided.size > MAX_REMEMBERED_CALLS) {
      const oldest = this.#decided.keys().next();
      if (!oldest.done) this.#decided.delete(oldest.value);
    }
  }

  /** The allowed call remembered for `toolUseId`, or undefined when none is. */
  decided(toolUseId: string): DecidedCall | undefined {
    return this.#decided.get(toolUseId);
  }

  /**
   * Forgets the call `toolUseId` because its outcome is recorded, and keeps the id among the recently recorded
   * ones (the newest 10000), so a repeated outcome event for it is told from a call that ran ungated.
   */
  forget(toolUseId: string): void {
    this.#decided.delete(toolUseId);
    this.#recorded.delete(toolUseId);
    this.#recorded.add(toolUseId);
    if (this.#recorded.size > MAX_REMEMBERED_CALLS) {
      const oldest = this.#recorded.values().next();
      if (!oldest.done) this.#recorded.delete(oldest.value);
    }
  }

  /** Whether the outcome of `toolUseId` was recorded recently (one of the newest 10000 recorded). */
  wasRecorded(toolUseId: string): boolean {
    return this.#recorded.has(toolUseId);
  }

  /**
   * Reports a record that could not be written: to `onRecordFailure` when it is set, else as any other reported
   * failure (`report`), so it is never silent. A throwing callback never breaks the caller.
   */
  reportRecordFailure(error: GovernanceError): void {
    if (this.#onRecordFailure === undefined) {
      this.report(error);
      return;
    }
    try {
      this.#onRecordFailure(error);
    } catch {
      // The callback is the builder's; a failure in it is not ours to propagate.
    }
  }

  /**
   * Reports a failure that is not thrown. It goes to `onError`; without one it goes to `console.error`, so
   * nothing the adapter reports is silent. A throwing callback never breaks the caller.
   */
  report(error: GovernanceError): void {
    try {
      if (this.#onError !== undefined) {
        this.#onError(error);
        return;
      }
      const cause = error.cause === undefined ? '' : ` (cause: ${messageOf(error.cause)})`;
      // The default sink: the builder gave no onError.
      console.error(`[@noblecloak/claude-agent-sdk] ${error.code}: ${error.message}${cause}`);
    } catch {
      // The sink is the builder's; a failure in it is not ours to propagate.
    }
  }
}

/** Builds the adapter's shared state. Nothing is read from `/v1` until the first governed call. */
export function createGovernance(options: GovernanceOptions): Governance {
  return new Governance(options);
}

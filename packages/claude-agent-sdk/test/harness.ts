/**
 * A deployment for tests: the spec package's mock served in-process (no sockets), with a log of every request
 * and a hook to force a route's answer. The token is the creator service principal's.
 */
import { createMock } from '@noblecloak/spec';
import type { Mock, MockOptions } from '@noblecloak/spec';
import type { Approval } from '@noblecloak/client/governance-api';
import type { HookCallback, HookInput, Options } from '@anthropic-ai/claude-agent-sdk';

import { createGovernance, governedOptions } from '../src/index.js';
import type { Governance, GovernanceOptions, GovernedOptionsConfig } from '../src/index.js';

export const BASE_URL = 'https://govern.mock.test';

export interface LoggedRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  /** The `Idempotency-Key` header of the request, when it had one. */
  readonly idempotencyKey?: string | undefined;
}

export type Intercept = (
  request: Request,
  body: unknown
) => Response | undefined | Promise<Response | undefined>;

/**
 * The mock's tools a test maps Claude Code tool names to: a read tool the policy allows, a delete tool it
 * denies and an external tool it asks about. `mcp:tracker:search`, `mcp:crm:delete_account` and
 * `ext:local:send_email` are the mock's own catalog.
 */
export const REFS = {
  Read: 'mcp:tracker:search',
  Bash: 'mcp:crm:delete_account',
  Write: 'ext:local:send_email',
} as const;

export interface Harness {
  readonly mock: Mock;
  readonly governance: Governance;
  readonly requests: LoggedRequest[];
  readonly tokens: Awaited<ReturnType<Mock['tokens']>>;
  intercept: Intercept | undefined;
  /** Governed options built over `governance`, with `REFS` as the tool refs unless `config` names others. */
  options(options?: Options, config?: GovernedOptionsConfig): Options;
  /** A governance object with the same wiring and its own state. */
  anotherGovernance(extra?: Partial<GovernanceOptions>): Governance;
  /** Governed options built over `governance` (one from `anotherGovernance`), as `options` builds them over `harness.governance`. */
  optionsOver(governance: Governance, options?: Options, config?: GovernedOptionsConfig): Options;
}

export async function createHarness(
  governance: Partial<GovernanceOptions> = {},
  mockOptions: MockOptions = {}
): Promise<Harness> {
  const mock = await createMock({ audience: BASE_URL, ...mockOptions });
  const tokens = await mock.tokens();
  const requests: LoggedRequest[] = [];
  const harness: Harness = {
    mock,
    tokens,
    requests,
    intercept: undefined,
    governance: undefined as unknown as Governance,
    options: (options = {}, config = {}) =>
      governedOptions(harness.governance, options, { toolRefs: REFS, ...config }),
    anotherGovernance: (extra = {}) => make(extra),
    optionsOver: (over, options = {}, config = {}) =>
      governedOptions(over, options, { toolRefs: REFS, ...config }),
  };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = request.method === 'GET' ? '' : await request.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    requests.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body,
      idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
    });
    const forced = await harness.intercept?.(request, body);
    if (forced !== undefined) return forced;
    return mock.app.fetch(request);
  };
  function make(extra: Partial<GovernanceOptions>): Governance {
    return createGovernance({
      baseUrl: BASE_URL,
      getToken: () => tokens.creator,
      fetch: fetchImpl,
      ...governance,
      ...extra,
    });
  }
  (harness as { governance: Governance }).governance = make({});
  return harness;
}

/** The registered decide hook of governed options, the function the SDK would call. */
export function hookOf(options: Options): HookCallback {
  const matchers = options.hooks?.PreToolUse;
  const hook = matchers?.[0]?.hooks[0];
  if (hook === undefined) throw new Error('the options register no PreToolUse hook');
  return hook;
}

/** A `PreToolUse` input as the SDK builds it, with the members a test overrides. */
export function preToolUse(
  toolName: string,
  toolInput: unknown,
  extra: Record<string, unknown> = {}
): HookInput {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 'session-1',
    transcript_path: '/tmp/session-1.jsonl',
    cwd: '/work',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_01',
    ...extra,
  };
}

/**
 * The record hook of governed options, the function the SDK would call for `event`: the last matcher, because
 * the adapter adds its matcher after the caller's own.
 */
export function recordHookOf(
  options: Options,
  event: 'PostToolUse' | 'PostToolUseFailure' = 'PostToolUse'
): HookCallback {
  const matchers = options.hooks?.[event];
  const hook = matchers?.at(-1)?.hooks[0];
  if (hook === undefined) throw new Error(`the options register no ${event} hook`);
  return hook;
}

/** A `PostToolUse` input as the SDK builds it, with the members a test overrides. */
export function postToolUse(
  toolName: string,
  toolInput: unknown,
  toolResponse: unknown,
  extra: Record<string, unknown> = {}
): HookInput {
  return {
    hook_event_name: 'PostToolUse',
    session_id: 'session-1',
    transcript_path: '/tmp/session-1.jsonl',
    cwd: '/work',
    tool_name: toolName,
    tool_input: toolInput,
    tool_response: toolResponse,
    tool_use_id: 'toolu_01',
    ...extra,
  };
}

/** A `PostToolUseFailure` input as the SDK builds it, with the members a test overrides. */
export function postToolUseFailure(
  toolName: string,
  toolInput: unknown,
  error: string,
  extra: Record<string, unknown> = {}
): HookInput {
  return {
    hook_event_name: 'PostToolUseFailure',
    session_id: 'session-1',
    transcript_path: '/tmp/session-1.jsonl',
    cwd: '/work',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_01',
    error,
    ...extra,
  };
}

/** Runs a hook as the SDK does: with the tool use id and a live signal. */
export function run(
  hook: HookCallback,
  input: HookInput,
  signal: AbortSignal = new AbortController().signal
): ReturnType<HookCallback> {
  return hook(input, 'tool_use_id' in input ? input.tool_use_id : undefined, { signal });
}

/** A problem response the way the module API answers it. */
export const problem = (status: number, code: string): Response =>
  new Response(
    JSON.stringify({
      type: `https://docs.noblecloak.com/problems/${code}`,
      title: code,
      status,
    }),
    { status, headers: { 'content-type': 'application/problem+json' } }
  );

/**
 * Answers the routes whose path matches with the mock's own answer, with its `data` edited by `edit`. Replaces
 * any intercept the harness has.
 */
export function rewriteData(
  harness: Harness,
  match: RegExp,
  edit: (data: Record<string, unknown>) => void
): void {
  harness.intercept = async (request) => {
    if (!match.test(new URL(request.url).pathname)) return undefined;
    const answered = await harness.mock.app.fetch(request);
    const body = (await answered.json()) as { data: Record<string, unknown> };
    edit(body.data);
    return new Response(JSON.stringify(body), {
      status: answered.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

const base64Url = (bytes: Uint8Array | string): string =>
  btoa(typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/**
 * Makes the deployment answer the Resumption of approval `id` with `edit` applied to the real one, signed with
 * a key of the test's own, and publish that key as its key set: a validly signed Resumption that says what the
 * mock never would (a rejected resolution, a past expiry, another correlation). Replaces any intercept.
 */
export async function forgeResumption(
  harness: Harness,
  id: string,
  edit: (payload: Record<string, unknown>) => void
): Promise<void> {
  const real = await harness.governance.api.getResumption(id);
  if (!real.ok) throw new Error('the approval has no Resumption to forge from');
  const payload: Record<string, unknown> = { ...real.data };
  delete payload.signature;
  edit(payload);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const kid = 'forged-key';
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid }));
  const body = base64Url(JSON.stringify(payload));
  const signed = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey,
    new TextEncoder().encode(`${header}.${body}`)
  );
  const signature = `${header}.${body}.${base64Url(new Uint8Array(signed))}`;
  harness.intercept = (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/.well-known/jwks.json') {
      return Response.json({ keys: [{ ...jwk, kid, use: 'sig', alg: 'ES256' }] });
    }
    if (path === `/v1/approvals/${id}/resumption`) {
      return Response.json({ data: { ...payload, signature } });
    }
    return undefined;
  };
}

/** The approvals the creator principal has open, as the adapter's own client reads them. */
export async function openApprovals(harness: Harness): Promise<Approval[]> {
  const listed = await harness.governance.api.listApprovals('pending');
  if (!listed.ok) throw new Error('the mock did not list the approvals');
  return listed.data.rows;
}

/** An approver's answer to an approval, sent straight to the mock (not through the adapter's client). */
export async function resolveApproval(
  harness: Harness,
  id: string,
  how: 'approve' | 'deny'
): Promise<void> {
  const read = await harness.governance.api.getApproval(id);
  if (!read.ok) throw new Error(`the approval ${id} cannot be read`);
  const answered = await harness.mock.app.fetch(
    new Request(`${BASE_URL}/v1/approvals/${id}/${how}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${harness.tokens.approver}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expected_action_digest: read.data.action_digest }),
    })
  );
  if (answered.status !== 200) throw new Error(`${how} answered ${String(answered.status)}`);
}

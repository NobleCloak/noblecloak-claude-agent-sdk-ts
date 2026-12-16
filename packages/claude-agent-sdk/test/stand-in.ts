/**
 * A scripted stand-in for the SDK's `query`, for the resume tests (the real SDK runs only in the adapter's
 * end-to-end step). It reads the prompt the way the SDK does, runs a script for the turn (typically the model making
 * a call again through the decide hook of the options it was handed), emits one `result` message and then waits for
 * the prompt to end, which `resumeApproval` does once it has seen the result.
 */
import type { HookJSONOutput, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { approvalIdOf, denialCodeOf } from '../src/index.js';
import type { QueryFunction } from '../src/index.js';
import { hookOf, preToolUse, resolveApproval, run } from './harness.js';
import type { Harness } from './harness.js';

export const SEND = { to: 'a@example.com' };

/** One turn the stand-in ran. */
export interface Turn {
  /** The text of the prompt's first message. */
  readonly text: string;
  /** The options `query` was called with. */
  readonly options: Options;
  /** What happened, in order: `prompt`, `result`, `prompt_ended`, and whatever the script pushed. */
  readonly events: string[];
}

export interface StandIn {
  readonly query: QueryFunction;
  readonly turns: Turn[];
}

/** A stand-in whose turns run `script`; a script that throws makes `query` throw (a session that failed). */
export function standIn(
  script: (turn: Turn) => Promise<void> | void = () => undefined,
  result: Record<string, unknown> = { subtype: 'success', is_error: false }
): StandIn {
  const turns: Turn[] = [];
  const query: QueryFunction = ({ prompt, options }) =>
    (async function* (): AsyncGenerator<SDKMessage> {
      const iterator = prompt[Symbol.asyncIterator]();
      const first = await iterator.next();
      const content = first.done === true ? '' : first.value.message.content;
      const turn: Turn = {
        text: typeof content === 'string' ? content : '',
        options,
        events: ['prompt'],
      };
      turns.push(turn);
      const ended = iterator.next().then(() => {
        turn.events.push('prompt_ended');
      });
      await script(turn);
      turn.events.push('result');
      yield { type: 'result', ...result } as unknown as SDKMessage;
      await ended;
    })();
  return { query, turns };
}

/** The model making `Write` with `input` again, with a new `tool_use_id`, through the options' decide hook. */
export function retry(
  turn: Turn,
  session = 'session-1',
  input: unknown = SEND,
  toolUseId = 'toolu_retry'
): Promise<HookJSONOutput> {
  return run(
    hookOf(turn.options),
    preToolUse('Write', input, { session_id: session, tool_use_id: toolUseId })
  );
}

/** The first call of a session: denied for approval. Returns the approval id. */
export async function opened(
  harness: Harness,
  extra: Record<string, unknown> = {},
  input: unknown = SEND
): Promise<string> {
  const denied = await run(hookOf(harness.options()), preToolUse('Write', input, extra));
  if (denialCodeOf(denied) !== 'approval_required') throw new Error('the call opened no approval');
  const id = approvalIdOf(denied);
  if (id === undefined) throw new Error('the call opened no approval');
  return id;
}

/** The first call, and an approver's yes. */
export async function approved(
  harness: Harness,
  extra: Record<string, unknown> = {},
  input: unknown = SEND
): Promise<string> {
  const id = await opened(harness, extra, input);
  await resolveApproval(harness, id, 'approve');
  return id;
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Polls `check` until it holds or `ms` pass. */
export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('the condition did not hold in time');
    await sleep(10);
  }
}

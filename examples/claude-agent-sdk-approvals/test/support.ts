/** What the end-to-end tests read out of the processes and out of the requests the fake model received. */
import { join } from 'node:path';

import type { RecordedRequest } from '../src/fake-model.js';
import { eventsOf, sleep, until } from '../src/processes.js';
import type { Running } from '../src/processes.js';

export const BIN_DIR = join(import.meta.dirname, '../dist/bin');

/** The events a process has said (`say`), by name. */
export const said = (process: Running, event: string): Record<string, unknown>[] =>
  eventsOf(process).filter((e) => e.event === event);

/** Waits for the process to say `event`, and returns the first such event; a process that exits first is reported. */
export async function waitFor(
  process: Running,
  event: string,
  timeoutMs = 90_000
): Promise<Record<string, unknown>> {
  await until(
    () => said(process, event).length > 0,
    `${process.name} to say ${event}`,
    timeoutMs,
    () =>
      process.child.exitCode !== null && said(process, event).length === 0
        ? `${process.name} exited (${String(process.child.exitCode)}) without saying ${event}:\n${process.lines().join('\n')}`
        : undefined
  );
  return said(process, event)[0] ?? {};
}

/** Runs the agent to its end and returns what it said; the exit code is returned too. */
export async function finish(
  agent: Running
): Promise<{ code: number | null; events: Record<string, unknown>[] }> {
  const code = await agent.exited;
  return { code, events: eventsOf(agent) };
}

/** A pause long enough for a call that should not happen to show itself. */
export const settle = (): Promise<void> => sleep(750);

interface Block {
  readonly type?: string;
  readonly text?: string;
  readonly content?: unknown;
  readonly is_error?: boolean;
}
interface Message {
  readonly role?: string;
  readonly content?: string | Block[];
}

const blockText = (block: Block): string => {
  if (block.type === 'text') return block.text ?? '';
  if (block.type !== 'tool_result') return '';
  if (typeof block.content === 'string') return block.content;
  return Array.isArray(block.content) ? (block.content as Block[]).map(blockText).join('') : '';
};

/** The messages a request to the fake model carried. */
export const messagesOf = (request: RecordedRequest | undefined): Message[] =>
  (request?.body as { messages?: Message[] } | undefined)?.messages ?? [];

/** The text of the last message of a request, with the text of its tool results: what the model was last told. */
export function toldTo(request: RecordedRequest | undefined): string {
  const last = messagesOf(request).at(-1);
  if (last?.content === undefined) return '';
  return typeof last.content === 'string' ? last.content : last.content.map(blockText).join('\n');
}

/** How many tool results of the last message of a request are errors. */
export const errorResultsIn = (request: RecordedRequest | undefined): number => {
  const content = messagesOf(request).at(-1)?.content;
  return Array.isArray(content)
    ? content.filter((b) => b.type === 'tool_result' && b.is_error === true).length
    : 0;
};

/**
 * The Messages requests that were not streamed, or that offered the model no tools (spike finding S4: the CLI
 * always streams, and always lists its tools). The fake model answers SSE whatever the request asks, so only this
 * check notices a CLI that stops asking for a stream.
 */
export const unstreamedRequests = (requests: readonly RecordedRequest[]): RecordedRequest[] =>
  requests.filter((r) => {
    const body = r.body as { stream?: unknown; tools?: unknown } | undefined;
    return body?.stream !== true || !Array.isArray(body.tools) || body.tools.length === 0;
  });

/** The requests that are not the Messages call of the CLI: none, when the CLI only talks to the model. */
export const strayRequests = (requests: readonly RecordedRequest[]): RecordedRequest[] =>
  requests.filter((r) => r.method !== 'POST' || r.url !== '/v1/messages?beta=true');

/**
 * A fake Messages API: a local HTTP server the Claude Code CLI is pointed at with `ANTHROPIC_BASE_URL`. It
 * answers `POST /v1/messages` with a scripted server-sent-events stream, and records every request it gets, so
 * a test can read what the model was told (the denial reason of a call, the prompt that asks it to retry).
 * Nothing leaves localhost and no API key is checked.
 *
 * A script is a list of turns, one per request, in order: a turn is one or more tool calls (the model asks
 * for tools) or a final text. A request past the end of the script is answered with a plain text and counted
 * in `overran`, so a test can tell that the model was asked more often than the script planned.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One tool call of the model, by the name the CLI knows the tool by (`Bash`, `mcp__billing__issue_refund`). */
export interface ToolUse {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/** One answer of the model: tool calls (one or several in the same turn), or a final text. */
export type ScriptedTurn =
  { readonly tool_use: ToolUse | readonly ToolUse[] } | { readonly text: string };

export interface RecordedRequest {
  readonly method: string;
  /** The path and query, as the CLI sent them (`/v1/messages?beta=true`). */
  readonly url: string;
  /** The parsed JSON body; `undefined` when there was none or it was not JSON. */
  readonly body: unknown;
}

export interface FakeModel {
  /** The origin to give the CLI as `ANTHROPIC_BASE_URL`. */
  readonly baseUrl: string;
  /** Every request received, in order. */
  requests(): RecordedRequest[];
  /** How many requests asked for a turn past the end of the script. */
  overran(): number;
  close(): Promise<void>;
}

export interface FakeModelOptions {
  /** The port to listen on; 0 (the default) takes a free one. */
  readonly port?: number;
}

const OVERRAN_TEXT = 'The script of the fake model has no more turns.';

const frame = (event: string, data: unknown): string =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** The SSE body of one turn, in the shape of the Messages API stream. */
export function streamOf(turn: ScriptedTurn, index: number, model: string): string {
  const id = `msg_fake_${String(index)}`;
  const toolUses = 'tool_use' in turn ? [turn.tool_use].flat() : [];
  const usage = { input_tokens: 1, output_tokens: 1 };
  const parts = [
    frame('message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
  ];
  if ('text' in turn) {
    parts.push(
      frame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: turn.text },
      }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 })
    );
  } else {
    toolUses.forEach((use, position) => {
      parts.push(
        frame('content_block_start', {
          type: 'content_block_start',
          index: position,
          content_block: {
            type: 'tool_use',
            id: `toolu_fake_${String(index)}_${String(position)}`,
            name: use.name,
            input: {},
          },
        }),
        frame('content_block_delta', {
          type: 'content_block_delta',
          index: position,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(use.input) },
        }),
        frame('content_block_stop', { type: 'content_block_stop', index: position })
      );
    });
  }
  parts.push(
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'text' in turn ? 'end_turn' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    frame('message_stop', { type: 'message_stop' })
  );
  return parts.join('');
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string): unknown {
  try {
    return text === '' ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/** The model name the request asks for, echoed back in the answer. */
function modelOf(body: unknown): string {
  const model =
    typeof body === 'object' && body !== null ? (body as { model?: unknown }).model : undefined;
  return typeof model === 'string' ? model : 'fake-model';
}

export async function startFakeModel(
  script: readonly ScriptedTurn[],
  options: FakeModelOptions = {}
): Promise<FakeModel> {
  const received: RecordedRequest[] = [];
  let messages = 0;
  let overran = 0;

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = request.url ?? '';
    const method = request.method ?? '';
    const path = url.split('?')[0];
    // The test's way to read what the model was asked; not a request of the CLI, so it is not recorded.
    if (method === 'GET' && path === '/_requests') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ requests: received, overran }));
      return;
    }
    const body = parseJson(await readBody(request));
    received.push({ method, url, body });
    if (method !== 'POST' || path !== '/v1/messages') {
      // Anything but the Messages call is a surprise a test should see: the request is recorded, and refused.
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: url } })
      );
      return;
    }
    const index = messages;
    messages += 1;
    const scripted = script[index];
    if (scripted === undefined) overran += 1;
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    response.end(streamOf(scripted ?? { text: OVERRAN_TEXT }, index, modelOf(body)));
  };

  const server: Server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    requests: () => [...received],
    overran: () => overran,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

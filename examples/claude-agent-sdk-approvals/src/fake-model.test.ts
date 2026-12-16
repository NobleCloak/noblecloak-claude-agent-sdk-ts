import { afterEach, describe, expect, it } from 'vitest';

import { startFakeModel, streamOf } from './fake-model.js';
import type { FakeModel, ScriptedTurn } from './fake-model.js';

let model: FakeModel | undefined;
afterEach(async () => {
  await model?.close();
  model = undefined;
});

const post = (base: string, path = '/v1/messages?beta=true', body: unknown = { model: 'm' }) =>
  fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });

/** The `data` of every SSE frame of a body, with the event names. */
function framesOf(text: string): { event: string; data: Record<string, unknown> }[] {
  return text
    .split('\n\n')
    .filter((frame) => frame !== '')
    .map((frame) => {
      const [event, data] = frame.split('\n');
      return {
        event: String(event?.slice('event: '.length)),
        data: JSON.parse(String(data?.slice('data: '.length))) as Record<string, unknown>,
      };
    });
}

describe('streamOf', () => {
  it('streams a final text as one text block that ends the turn', () => {
    const frames = framesOf(streamOf({ text: 'Hello.' }, 0, 'fake'));
    expect(frames.map((f) => f.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(frames[2]?.data).toMatchObject({ delta: { type: 'text_delta', text: 'Hello.' } });
    expect(frames[4]?.data).toMatchObject({ delta: { stop_reason: 'end_turn' } });
  });

  it('streams each tool call as its own block, with the input as JSON, and stops for the tools', () => {
    const turn: ScriptedTurn = {
      tool_use: [
        { name: 'Bash', input: { command: 'ls' } },
        { name: 'Read', input: { file_path: '/a' } },
      ],
    };
    const frames = framesOf(streamOf(turn, 3, 'fake'));
    const starts = frames.filter((f) => f.event === 'content_block_start');
    expect(starts.map((f) => f.data.content_block)).toEqual([
      { type: 'tool_use', id: 'toolu_fake_3_0', name: 'Bash', input: {} },
      { type: 'tool_use', id: 'toolu_fake_3_1', name: 'Read', input: {} },
    ]);
    const deltas = frames.filter((f) => f.event === 'content_block_delta');
    expect(deltas.map((f) => (f.data.delta as { partial_json: string }).partial_json)).toEqual([
      '{"command":"ls"}',
      '{"file_path":"/a"}',
    ]);
    expect(frames.at(-2)?.data).toMatchObject({ delta: { stop_reason: 'tool_use' } });
  });
});

describe('the fake model server', () => {
  it('answers each Messages request with the next turn, and records the request', async () => {
    model = await startFakeModel([{ text: 'one' }, { text: 'two' }]);
    const first = await (await post(model.baseUrl, undefined, { model: 'claude-x', n: 1 })).text();
    const second = await (await post(model.baseUrl)).text();
    expect(first).toContain('"text":"one"');
    expect(first).toContain('"model":"claude-x"');
    expect(second).toContain('"text":"two"');
    expect(model.requests().map((r) => [r.method, r.url])).toEqual([
      ['POST', '/v1/messages?beta=true'],
      ['POST', '/v1/messages?beta=true'],
    ]);
    expect(model.requests()[0]?.body).toEqual({ model: 'claude-x', n: 1 });
    expect(model.overran()).toBe(0);
  });

  it('counts a request past the end of the script, and answers it with a plain text', async () => {
    model = await startFakeModel([{ text: 'only' }]);
    await post(model.baseUrl);
    const past = await (await post(model.baseUrl)).text();
    expect(past).toContain('no more turns');
    expect(model.overran()).toBe(1);
  });

  it('records and refuses anything but the Messages call, so a test sees it', async () => {
    model = await startFakeModel([{ text: 'x' }]);
    const answered = await fetch(`${model.baseUrl}/v1/other`, { method: 'POST', body: 'not json' });
    expect(answered.status).toBe(404);
    const probe = await fetch(`${model.baseUrl}/v1/messages`);
    expect(probe.status).toBe(404);
    expect(model.requests().map((r) => r.url)).toEqual(['/v1/other', '/v1/messages']);
    expect(model.requests()[0]?.body).toBeUndefined();
    // The refused requests did not use a turn.
    expect(await (await post(model.baseUrl)).text()).toContain('"text":"x"');
  });

  it('lets a test read the requests over HTTP without recording that read', async () => {
    model = await startFakeModel([{ text: 'x' }]);
    await post(model.baseUrl);
    const read = (await (await fetch(`${model.baseUrl}/_requests`)).json()) as {
      requests: unknown[];
      overran: number;
    };
    expect(read.requests).toHaveLength(1);
    expect(read.overran).toBe(0);
    expect(model.requests()).toHaveLength(1);
  });
});

import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runDemo } from '../src/demo.js';
import { BIN_DIR } from './support.js';

describe('the demo, as separate processes', () => {
  it('reports a process that fails, and stops what it started', async () => {
    await expect(
      runDemo({ binDir: join(import.meta.dirname, 'no-such-directory') })
    ).rejects.toThrow(/the agent failed|exited/);
  });

  it('the mock, the model, the agent, the worker and the approver each run in a process of their own: the refund happens once', async () => {
    const lines: string[] = [];
    const result = await runDemo({
      binDir: BIN_DIR,
      onLine: (name, line) => lines.push(`[${name}] ${line}`),
    });
    expect(result.refunds, lines.join('\n')).toBe(1);
    expect(result.approvalState).toBe('consumed');
    expect(result.modelRequests).toBe(4);
    expect(result.events.map((e) => `${e.process}:${e.event}`)).toEqual(
      expect.arrayContaining([
        'model1:model_ready',
        'agent:tool_denied',
        'agent:agent_finished',
        'worker:worker_ready',
        'approver:approved',
        'worker:worker_resumed',
      ])
    );
    // The approver answered the refund's approval and no other: the mock holds a pending one of its own.
    const approved = lines.filter((l) => l.startsWith('[approver] ') && l.includes('"approved"'));
    const denied = lines.find((l) => l.startsWith('[agent] ') && l.includes('"tool_denied"'));
    const approvalId = /"approval_id":"([^"]+)"/.exec(denied ?? '')?.[1];
    expect(approvalId).toBeDefined();
    expect(approved).toEqual([
      `[approver] {"event":"approved","approval_ids":["${String(approvalId)}"]}`,
    ]);
    // The agent ended before the worker started: the session lived in Claude Code's transcript.
    const order = lines.map((l) => l.slice(0, l.indexOf(']') + 1));
    expect(order.lastIndexOf('[agent]')).toBeLessThan(order.indexOf('[worker]'));
  });
});

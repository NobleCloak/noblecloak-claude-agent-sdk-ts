/** The deployment helpers, against the mock the example's processes use (started by `Stack`). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  approvePending,
  denyPending,
  EXAMPLE_TOOLS,
  listApprovals,
  listRecords,
  registerTools,
} from './deployment.js';
import { buildOptions, REFUND_TOOL } from './session.js';
import { Stack } from './stack.js';
import { createGovernance } from '@noblecloak/claude-agent-sdk';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';

let stack: Stack;
beforeAll(async () => {
  stack = await Stack.start({ binDir: 'unused' });
});
afterAll(async () => {
  await stack.stop();
});

/** A governed session's decide hook, run for a refund: the call is denied and opens an approval. */
async function openApproval(order: string): Promise<void> {
  const governance = createGovernance({
    baseUrl: stack.baseUrl,
    getToken: () => stack.tokens.creator,
  });
  const options = buildOptions(governance, {
    workDir: stack.workDir,
    refundLog: stack.refundLog,
    permissionMode: 'default',
    allowedTools: [REFUND_TOOL],
  });
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
  const input = {
    hook_event_name: 'PreToolUse',
    session_id: `session-${order}`,
    transcript_path: '/tmp/session.jsonl',
    cwd: stack.workDir,
    tool_name: REFUND_TOOL,
    tool_input: { order, amount: 1 },
    tool_use_id: `toolu_${order}`,
  } as HookInput;
  const output = await hook?.(input, `toolu_${order}`, { signal: new AbortController().signal });
  expect(JSON.stringify(output)).toContain('approval_required');
}

const deployment = (): { baseUrl: string } => ({ baseUrl: stack.baseUrl });

describe('registerTools', () => {
  it('registers the tools of the example', () => {
    // `Stack.start` registered them in `beforeAll`: it would have thrown on any refusal.
    expect(EXAMPLE_TOOLS.map((t) => t.tool_ref)).toEqual([
      'ext:billing:issue_refund',
      'ext:claude-code:bash',
    ]);
  });

  it('throws on a refusal of the body, 400 included, and says what the deployment answered', async () => {
    // The mock answers 400 to a tool it already holds: the example does not tolerate it.
    await expect(registerTools(deployment(), stack.tokens.creator)).rejects.toThrow(
      /registering ext:billing:issue_refund answered 400: .+/s
    );
  });

  it('reports a refusal of the token', async () => {
    await expect(registerTools(deployment(), 'not-a-token')).rejects.toThrow(
      /registering ext:billing:issue_refund answered 401/
    );
  });
});

describe('the approver', () => {
  it('approves only the approvals it is given, and rejects only the ones it is given', async () => {
    // What the mock itself holds pending, which the approver sees and the agent's principal does not.
    const seeded = (await listApprovals(deployment(), stack.tokens.approver, 'pending')).map(
      (a) => a.id
    );
    await openApproval('a');
    await openApproval('b');
    await openApproval('c');
    const pending = await listApprovals(deployment(), stack.tokens.creator, 'pending');
    expect(pending).toHaveLength(3);
    const [first, second, third] = pending.map((a) => a.id);

    expect(await approvePending(deployment(), stack.tokens.approver, ['no-such-id'])).toEqual([]);
    expect(await approvePending(deployment(), stack.tokens.approver, [String(first)])).toEqual([
      first,
    ]);
    expect(await denyPending(deployment(), stack.tokens.approver, [String(second)])).toEqual([
      second,
    ]);

    const states = async (state: string): Promise<string[]> =>
      (await listApprovals(deployment(), stack.tokens.creator, state)).map((a) => a.id);
    expect(await states('approved')).toEqual([first]);
    expect(await states('rejected')).toEqual([second]);
    expect(await states('pending')).toEqual([third]);

    // With no ids, everything pending is answered.
    expect(await approvePending(deployment(), stack.tokens.approver)).toEqual([...seeded, third]);
    expect(await denyPending(deployment(), stack.tokens.approver)).toEqual([]);
  });

  it('reports a refusal of a listing', async () => {
    await expect(approvePending(deployment(), 'not-a-token')).rejects.toThrow(
      /listing approvals answered 401/
    );
    await expect(denyPending(deployment(), 'not-a-token')).rejects.toThrow(
      /listing approvals answered 401/
    );
    await expect(listApprovals(deployment(), 'not-a-token', 'pending')).rejects.toThrow(
      /listing approvals answered 401/
    );
    await expect(listRecords(deployment(), 'not-a-token')).rejects.toThrow(
      /listing records answered 401/
    );
  });
});

describe('listRecords', () => {
  it('lists what the deployment holds, as the service principal', async () => {
    expect(Array.isArray(await listRecords(deployment(), stack.tokens.creator))).toBe(true);
  });
});

/**
 * End to end: the real Claude Agent SDK and the Claude Code CLI it starts, driven by a scripted fake model, over
 * the spec package's mock deployment. The agent, the worker and the approver are separate node processes; the
 * model is one more. Nothing here needs an Anthropic key or a network beyond localhost.
 *
 * Each case can fail: the mutation that turns it red is named next to it (the comment above the case).
 */
import { afterEach, describe, expect, it } from 'vitest';

import { DEMO_SCRIPT, REFUND } from '../src/demo.js';
import type { RecordedRequest, ScriptedTurn } from '../src/fake-model.js';
import { REFUND_TOOL } from '../src/session.js';
import { Stack } from '../src/stack.js';
import {
  BIN_DIR,
  errorResultsIn,
  finish,
  said,
  settle,
  strayRequests,
  toldTo,
  unstreamedRequests,
  waitFor,
} from './support.js';

let stack: Stack | undefined;

async function started(): Promise<Stack> {
  stack = await Stack.start({ binDir: BIN_DIR });
  return stack;
}

afterEach(async () => {
  const models = stack?.startedModels ?? [];
  let requests: RecordedRequest[];
  try {
    requests = (await Promise.all(models.map((m) => m.requests()))).flat();
  } finally {
    await stack?.stop();
    stack = undefined;
  }
  // Every case: every request the CLI made to the model was streamed and carried tools (S4).
  expect(unstreamedRequests(requests)).toEqual([]);
});

const refund = (order: string, amount: number): ScriptedTurn => ({
  tool_use: { name: REFUND_TOOL, input: { order, amount } },
});

describe('the retry loop, with the real SDK and CLI', () => {
  // Break it: `governedOptions` registers no `PreToolUse` matcher (the refund runs before any approval), or
  // `record.ts` drops `approval_id` (the record of the call that ran names no approval).
  it('denied, approved, resumed with the retry prompt, the call made again, redeemed: the tool runs exactly once', async () => {
    const s = await started();
    const model = await s.startModel(DEMO_SCRIPT);

    const agent = s.agent(model);
    const { code, events } = await finish(agent);
    expect(code, agent.lines().join('\n')).toBe(0);
    const denied = events.find((e) => e.event === 'tool_denied');
    expect(denied).toMatchObject({
      tool: REFUND_TOOL,
      input: REFUND,
      code: 'approval_required',
    });
    const approvalId = String(denied?.approval_id);
    expect(approvalId).not.toBe('undefined');
    // The session ended on the denial: the tool has not run, and one approval waits.
    expect(s.refunds()).toEqual([]);
    expect((await s.approvals('pending')).map((a) => a.id)).toEqual([approvalId]);

    // The agent process is gone; the session is in Claude Code's transcript. The worker finds it there.
    const worker = s.worker(model);
    await waitFor(worker, 'worker_ready');
    const approver = s.approver();
    expect(await approver.exited).toBe(0);
    const resumed = await waitFor(worker, 'worker_resumed');
    expect(resumed).toMatchObject({ approval_id: approvalId, status: 'resumed' });
    await settle();

    // The tool ran once, with the approved arguments, and the approval is consumed.
    expect(s.refunds()).toEqual([`refunded ${REFUND.order} ${String(REFUND.amount)}`]);
    expect((await s.approvals('consumed')).map((a) => a.id)).toEqual([approvalId]);

    // The record of the call that ran carries the approval id.
    const records = await s.records();
    const ran = records.filter((r) => JSON.stringify(r).includes(approvalId));
    expect(ran, JSON.stringify(records)).toHaveLength(1);
    expect(ran[0]).toMatchObject({ tool_ref: 'ext:billing:issue_refund', approval_id: approvalId });

    // What the model was told: the real CLI only called the Messages API, once per turn.
    const requests = await model.requests();
    expect(strayRequests(requests)).toEqual([]);
    expect(requests).toHaveLength(DEMO_SCRIPT.length);
    expect(await model.overran()).toBe(0);
    expect(toldTo(requests[1])).toContain('noblecloak:approval_required');
    expect(toldTo(requests[1])).toContain(`[approval_id=${approvalId}]`);
    expect(errorResultsIn(requests[1])).toBe(1);
    // The resumed session starts with the retry prompt, which names the approval.
    expect(toldTo(requests[2])).toContain(`approval ${approvalId}`);
    expect(toldTo(requests[2])).toContain('Repeat that denied call');
    // The retry went through: its result was not an error.
    expect(errorResultsIn(requests[3])).toBe(0);
  });

  // Break it: the decide request sends `amount: 25` whatever the call's amount (hook.ts, the `arguments` of the
  // request): the retry is then sent as the approved call, which the hook's own digest check refuses
  // (`digest_mismatch`), so no new approval opens. This case pins that the hook sends the call's own arguments and
  // that the deployment keys an approval by them; no adapter change reaches the redeem path from here, because a
  // call with other arguments gets no 409 naming the approved approval.
  it('a model that retries with different arguments opens a new approval, and the tool does not run', async () => {
    const s = await started();
    const model = await s.startModel([
      refund('1042', 25),
      { text: 'Waiting for the approval.' },
      refund('1042', 9999),
      { text: 'Waiting again.' },
    ]);
    const { events } = await finish(s.agent(model));
    const first = String(events.find((e) => e.event === 'tool_denied')?.approval_id);

    const worker = s.worker(model);
    await waitFor(worker, 'worker_ready');
    await s.approver().exited;
    // The resumed session ran to its end, and the approval was not redeemed: the call was another identity.
    const outcome = await waitFor(worker, 'worker_resumed');
    expect(outcome).toMatchObject({ approval_id: first, status: 'not_retried' });
    await settle();

    expect(s.refunds()).toEqual([]);
    expect((await s.approvals('approved')).map((a) => a.id)).toEqual([first]);
    const pending = await s.approvals('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).not.toBe(first);
    const requests = await model.requests();
    expect(toldTo(requests[3])).toContain('noblecloak:approval_required');
    expect(toldTo(requests[3])).toContain(`[approval_id=${pending[0]?.id ?? ''}]`);
  });

  // Break it: `resumeApproval` answers `waiting` for a rejected approval (the worker never reports it closed).
  it('a rejected approval: the worker reports it closed, the session is not resumed and the tool does not run', async () => {
    const s = await started();
    const model = await s.startModel([refund('1042', 25), { text: 'Waiting for the approval.' }]);
    const { events } = await finish(s.agent(model));
    const approvalId = String(events.find((e) => e.event === 'tool_denied')?.approval_id);

    // One worker for this approval: it waits until the approval leaves pending, then reads how it ended.
    const worker = s.worker(model, {}, approvalId);
    const approver = s.approver([], true);
    expect(await approver.exited).toBe(0);
    expect(said(approver, 'denied')).toHaveLength(1);
    const outcome = await waitFor(worker, 'worker_outcome');
    expect(outcome).toMatchObject({ approval_id: approvalId, status: 'closed', state: 'rejected' });
    await settle();

    expect(s.refunds()).toEqual([]);
    // The model was not asked again: the session did not start.
    expect(await model.requests()).toHaveLength(2);
    expect(await s.approvals('consumed')).toEqual([]);
  });

  // Break it: `redeem.ts` treats every session as the one that opened the approval.
  it('a second session of the same principal making the same call is denied approval_other_session, and the first can still redeem it', async () => {
    const s = await started();
    const first = await s.startModel(
      [
        refund('1042', 25),
        { text: 'Waiting for the approval.' },
        refund('1042', 25),
        { text: 'Done.' },
      ],
      'model-first'
    );
    const second = await s.startModel(
      [refund('1042', 25), { text: 'It was not allowed.' }],
      'model-second'
    );

    const firstAgent = await finish(s.agent(first, {}, 'agent-first'));
    const approvalId = String(
      firstAgent.events.find((e) => e.event === 'tool_denied')?.approval_id
    );
    expect(await s.approver().exited).toBe(0);
    expect((await s.approvals('approved')).map((a) => a.id)).toEqual([approvalId]);

    // Another session, the same principal, the same call: the approval is not its own to redeem.
    const secondAgent = await finish(s.agent(second, {}, 'agent-second'));
    expect(secondAgent.events.find((e) => e.event === 'tool_denied')).toMatchObject({
      tool: REFUND_TOOL,
      code: 'approval_other_session',
    });
    expect(s.refunds()).toEqual([]);
    // Nothing was consumed: the approval is still available to the session it belongs to.
    expect((await s.approvals('approved')).map((a) => a.id)).toEqual([approvalId]);
    expect(await s.approvals('consumed')).toEqual([]);

    const worker = s.worker(first);
    expect(await waitFor(worker, 'worker_resumed')).toMatchObject({
      approval_id: approvalId,
      status: 'resumed',
    });
    await settle();
    expect(s.refunds()).toEqual(['refunded 1042 25']);
    expect((await s.approvals('consumed')).map((a) => a.id)).toEqual([approvalId]);
  });

  // Break it: `governedOptions` registers no `PreToolUse` matcher.
  it("permissionMode 'bypassPermissions' with allowedTools ['Bash'] is still gated: Bash runs only once approved, and once", async () => {
    const s = await started();
    const bash = {
      tool_use: { name: 'Bash', input: { command: `echo ran >> '${s.refundLog}'` } },
    } satisfies ScriptedTurn;
    const model = await s.startModel([bash, { text: 'Waiting.' }, bash, { text: 'Done.' }]);
    const env = { NC_PERMISSION_MODE: 'bypassPermissions', NC_ALLOWED_TOOLS: 'Bash' };

    const { events } = await finish(s.agent(model, env));
    expect(events.find((e) => e.event === 'tool_denied')).toMatchObject({
      tool: 'Bash',
      code: 'approval_required',
    });
    expect(s.refunds()).toEqual([]);

    const worker = s.worker(model, env);
    await waitFor(worker, 'worker_ready');
    expect(await s.approver().exited).toBe(0);
    expect(await waitFor(worker, 'worker_resumed')).toMatchObject({ status: 'resumed' });
    await settle();
    // The command ran, and once: the gate held it back until the approval, and the approval was spent.
    expect(s.refunds()).toEqual(['ran']);
  });

  // Break it: the decide request sends `amount: 25` whatever the call's amount (hook.ts): the second call of the
  // turn (amount 20) is sent as another call, and the hook's digest check refuses it.
  it('a turn with two tool calls: each is decided on its own, and neither runs without its approval', async () => {
    const s = await started();
    const model = await s.startModel([
      {
        tool_use: [
          { name: REFUND_TOOL, input: { order: '1001', amount: 10 } },
          { name: REFUND_TOOL, input: { order: '1002', amount: 20 } },
        ],
      },
      { text: 'Both need an approval.' },
      refund('1001', 10),
      { text: 'The first was refunded.' },
    ]);

    const { events } = await finish(s.agent(model));
    const denied = events.filter((e) => e.event === 'tool_denied');
    expect(denied.map((e) => e.code)).toEqual(['approval_required', 'approval_required']);
    const ids = denied.map((e) => String(e.approval_id));
    expect(new Set(ids).size).toBe(2);
    expect(s.refunds()).toEqual([]);
    expect(await s.approvals('pending')).toHaveLength(2);

    // The person approves one of them: the call it covers is the one that runs, and the other still waits.
    const forFirst = String(
      denied.find((e) => JSON.stringify(e.input).includes('1001'))?.approval_id
    );
    const forSecond = ids.find((id) => id !== forFirst) ?? '';
    const worker = s.worker(model);
    await waitFor(worker, 'worker_ready');
    expect(await s.approver([forFirst]).exited).toBe(0);
    expect(await waitFor(worker, 'worker_resumed')).toMatchObject({
      approval_id: forFirst,
      status: 'resumed',
    });
    await settle();

    expect(s.refunds()).toEqual(['refunded 1001 10']);
    expect((await s.approvals('pending')).map((a) => a.id)).toEqual([forSecond]);
    expect((await s.approvals('consumed')).map((a) => a.id)).toEqual([forFirst]);
  });

  // Break it: set the matcher's `onFailure` to 'continue' in `governedOptions` (the throwing hook then lets the
  // tool run). A hook that never answers is blocked by the CLI whatever `onFailure` says (the model is told the
  // hook did not respond); what the matcher decides there is how long the call waits: break it by ignoring
  // `hookTimeoutSeconds` in `governedOptions`, and the call waits the default 60 s, past the bound below.
  it.each([
    ['throws', { NC_BREAK_HOOK: 'throw' }],
    ['times out', { NC_BREAK_HOOK: 'hang', NC_HOOK_TIMEOUT_SECONDS: '1' }],
  ])('a decide hook that %s blocks the tool', async (_how, env) => {
    const s = await started();
    const model = await s.startModel([refund('1042', 25), { text: 'It was blocked.' }]);

    const agent = s.agent(model, env);
    const startedAt = Date.now();
    const { code, events } = await finish(agent);
    // The hook's timeout is one second: the session is over long before the default of 60 seconds.
    expect(Date.now() - startedAt).toBeLessThan(30_000);
    expect(code, agent.lines().join('\n')).toBe(0);
    await settle();

    // The tool is auto-approved by allowedTools, so only the failed gate stands between it and a run.
    expect(s.refunds()).toEqual([]);
    expect(events.find((e) => e.event === 'tool_denied')).toMatchObject({ tool: REFUND_TOOL });
    // The model got an error for the call, not a result.
    const requests = await model.requests();
    expect(errorResultsIn(requests[1])).toBe(1);
    expect(s.refunds()).toEqual([]);
    expect(await s.approvals('pending')).toEqual([]);
  });
});

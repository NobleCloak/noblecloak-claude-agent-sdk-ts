/**
 * The whole loop, unattended: the mock and the fake model, then the agent (whose refund is denied until a person
 * approves), then the worker, then the approver, each its own node process. The refund must have happened exactly
 * once.
 */
import type { ScriptedTurn } from './fake-model.js';
import { eventsOf, hasSaid, sleep, until } from './processes.js';
import { REFUND_TOOL } from './session.js';
import { Stack } from './stack.js';

/** The refund the model asks for: the same call is made again once the approval is approved. */
export const REFUND = { order: '1042', amount: 25 } as const;

/** What the fake model says, turn by turn: ask, hear that it needs approval, ask again when told, finish. */
export const DEMO_SCRIPT: readonly ScriptedTurn[] = [
  { tool_use: { name: REFUND_TOOL, input: REFUND } },
  { text: 'The refund needs an approval. I will wait for it.' },
  { tool_use: { name: REFUND_TOOL, input: REFUND } },
  { text: 'The refund was issued.' },
];

export interface DemoOptions {
  /** The directory holding the built entry points. */
  readonly binDir: string;
  /** Called with each line a process writes, tagged with its name. */
  readonly onLine?: (process: string, line: string) => void;
}

export interface DemoResult {
  readonly refunds: number;
  readonly events: { process: string; event: string }[];
  /** The state of the approval the refund opened, read back from the deployment. */
  readonly approvalState: string | undefined;
  /** How many times the fake model was asked. */
  readonly modelRequests: number;
}

export async function runDemo(options: DemoOptions): Promise<DemoResult> {
  const stack = await Stack.start(options);
  try {
    const model = await stack.startModel(DEMO_SCRIPT);

    const agent = stack.agent(model);
    if ((await agent.exited) !== 0) throw new Error('the agent failed');
    if (!hasSaid(agent, 'tool_denied')) throw new Error('the agent was not denied');

    // The agent process is gone. The session is in Claude Code's transcript, in the configuration directory.
    const worker = stack.worker(model);
    await until(
      () => hasSaid(worker, 'worker_ready'),
      'the worker to start',
      30_000,
      () => (worker.child.exitCode === null ? undefined : 'the worker exited')
    );

    // Only the refund's approval: the mock holds a pending one of its own, over a spending limit. The agent's
    // principal lists only its own approvals.
    const approver = stack.approver((await stack.approvals('pending')).map((a) => a.id));
    if ((await approver.exited) !== 0) throw new Error('the approver failed');

    await until(
      () => hasSaid(worker, 'worker_resumed'),
      'the worker to resume the session',
      90_000
    );
    // Give a second, wrongly made, refund time to show itself.
    await sleep(500);

    const [approval] = await stack.approvals('consumed');
    const running = [stack.mock, model.process, agent, worker, approver];
    return {
      refunds: stack.refunds().length,
      events: running.flatMap((r) =>
        eventsOf(r).map((e) => ({ process: r.name, event: String(e.event) }))
      ),
      approvalState: approval?.state,
      modelRequests: (await model.requests()).length,
    };
  } finally {
    await stack.stop();
  }
}

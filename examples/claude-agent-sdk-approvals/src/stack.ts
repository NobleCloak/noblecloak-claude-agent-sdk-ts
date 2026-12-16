/**
 * The processes of the example, started and wired: the spec package's mock as the deployment, a fake model
 * (one per session), and the agent, the worker and the approver, each a node process of its own. The demo and
 * the end-to-end tests both run on it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { listApprovals, listRecords, registerTools } from './deployment.js';
import type { ApprovalRow } from './deployment.js';
import type { RecordedRequest, ScriptedTurn } from './fake-model.js';
import { hasSaid, start, stopAll, until } from './processes.js';
import type { Running } from './processes.js';

/** A key that looks like one and is not: the CLI wants a credential to start, and the fake model checks none. */
const FAKE_API_KEY = 'sk-ant-fake-not-a-real-key';

/** Variables that would give the CLI a real credential or send it to a provider other than the fake model. */
const REAL_CREDENTIALS = [
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
];

export interface StackOptions {
  /** The directory holding the built entry points (agent.js, worker.js, approve.js, model.js). */
  readonly binDir: string;
  /** Called with each line a process writes, tagged with its name. */
  readonly onLine?: (process: string, line: string) => void;
}

/** A fake model process: where to point a session, and what it was asked. */
export interface ModelProcess {
  readonly baseUrl: string;
  readonly process: Running;
  requests(): Promise<RecordedRequest[]>;
  overran(): Promise<number>;
}

/** The `sub` of a JWT access token. */
export function subOf(token: string): string {
  const payload = token.split('.')[1] ?? '';
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: string };
  if (claims.sub === undefined) throw new Error('the token has no sub');
  return claims.sub;
}

export class Stack {
  readonly #running: Running[] = [];
  #models = 0;
  /** Every fake model this stack started. */
  readonly startedModels: ModelProcess[] = [];

  private constructor(
    readonly baseUrl: string,
    readonly tokens: { readonly creator: string; readonly approver: string },
    readonly workDir: string,
    readonly refundLog: string,
    readonly options: StackOptions,
    readonly mock: Running
  ) {
    this.#running.push(mock);
  }

  /** Starts the mock, as `nc-mock` serves it, registers the example's tools in it, and makes a working directory. */
  static async start(options: StackOptions): Promise<Stack> {
    const onLine = options.onLine ?? ((): void => undefined);
    const require = createRequire(import.meta.url);
    const spec = dirname(require.resolve('@noblecloak/spec/package.json'));
    const mock = start('mock', join(spec, 'dist/cli/nc-mock.js'), ['--port', '0'], {}, onLine);
    try {
      // The mock prints its address and the dev tokens as one JSON object, then serves.
      await until(
        () => mock.lines().join('\n').trim().endsWith('}'),
        'the mock to print its address',
        30_000
      );
      const printed = JSON.parse(mock.lines().join('\n')) as {
        base_url: string;
        tokens: { creator: string; approver: string };
      };
      await registerTools({ baseUrl: printed.base_url }, printed.tokens.creator);
      const workDir = mkdtempSync(join(tmpdir(), 'nc-claude-agent-sdk-'));
      for (const directory of ['cwd', 'home']) mkdirSync(join(workDir, directory));
      return new Stack(
        printed.base_url,
        printed.tokens,
        workDir,
        join(workDir, 'refunds.log'),
        options,
        mock
      );
    } catch (error) {
      await stopAll([mock]);
      throw error;
    }
  }

  get #onLine(): (process: string, line: string) => void {
    return this.options.onLine ?? ((): void => undefined);
  }

  #bin(name: string): string {
    return join(this.options.binDir, `${name}.js`);
  }

  /** What the agent and the worker run with: the deployment, the principal, the working directory, the model. */
  #sessionEnv(model: ModelProcess): Record<string, string | undefined> {
    return {
      NC_BASE_URL: this.baseUrl,
      NC_TOKEN: this.tokens.creator,
      NC_EXPECTED_PRINCIPAL: subOf(this.tokens.creator),
      NC_WORK_DIR: join(this.workDir, 'cwd'),
      NC_REFUND_LOG: this.refundLog,
      ANTHROPIC_BASE_URL: model.baseUrl,
      ANTHROPIC_API_KEY: FAKE_API_KEY,
      // The CLI finds the session it resumes under its configuration directory.
      HOME: join(this.workDir, 'home'),
      CLAUDE_CONFIG_DIR: join(this.workDir, 'claude-config'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_AUTOUPDATER: '1',
      ...Object.fromEntries(REAL_CREDENTIALS.map((name) => [name, undefined])),
    };
  }

  #spawn(
    name: string,
    bin: string,
    args: string[],
    env: Record<string, string | undefined>
  ): Running {
    const running = start(name, this.#bin(bin), args, env, this.#onLine);
    this.#running.push(running);
    return running;
  }

  /** Starts a fake model that answers with `script`, one turn per request. */
  async startModel(script: readonly ScriptedTurn[], name?: string): Promise<ModelProcess> {
    this.#models += 1;
    const label = name ?? `model${String(this.#models)}`;
    const file = join(this.workDir, `${label}.json`);
    writeFileSync(file, JSON.stringify(script));
    const process = this.#spawn(label, 'model', [], { NC_MODEL_SCRIPT: file });
    await until(
      () => hasSaid(process, 'model_ready'),
      `${label} to start`,
      30_000,
      () => (process.child.exitCode === null ? undefined : `${label} exited`)
    );
    const ready = process.lines().find((line) => line.includes('model_ready')) ?? '{}';
    const { base_url: baseUrl } = JSON.parse(ready) as { base_url: string };
    const read = async (): Promise<{ requests: RecordedRequest[]; overran: number }> =>
      (await (await fetch(`${baseUrl}/_requests`)).json()) as {
        requests: RecordedRequest[];
        overran: number;
      };
    const model: ModelProcess = {
      baseUrl,
      process,
      requests: async () => (await read()).requests,
      overran: async () => (await read()).overran,
    };
    this.startedModels.push(model);
    return model;
  }

  /** The agent: runs the prompt against `model` until the session ends. `extra` edits its environment. */
  agent(
    model: ModelProcess,
    extra: Record<string, string | undefined> = {},
    name = 'agent'
  ): Running {
    return this.#spawn(name, 'agent', [], { ...this.#sessionEnv(model), ...extra });
  }

  /** The worker: `runResumer`, or with `resume` an approval id, one `waitAndResume` of that approval. */
  worker(
    model: ModelProcess,
    extra: Record<string, string | undefined> = {},
    resume?: string,
    name = 'worker'
  ): Running {
    return this.#spawn(name, 'worker', [], {
      ...this.#sessionEnv(model),
      ...(resume === undefined ? {} : { NC_RESUME_APPROVAL: resume }),
      ...extra,
    });
  }

  /** The approver: approves (or with `deny`, rejects) the pending approvals, only `ids` when given. */
  approver(ids: readonly string[] = [], deny = false, name = 'approver'): Running {
    return this.#spawn(name, 'approve', [...(deny ? ['--deny'] : []), ...ids], {
      NC_BASE_URL: this.baseUrl,
      NC_APPROVER_TOKEN: this.tokens.approver,
    });
  }

  /** The approvals in `state`, oldest first, as the agent's service principal reads them. */
  approvals(state: string): Promise<ApprovalRow[]> {
    return listApprovals({ baseUrl: this.baseUrl }, this.tokens.creator, state);
  }

  /** The records the adapter's record hook wrote. */
  records(): Promise<Record<string, unknown>[]> {
    return listRecords({ baseUrl: this.baseUrl }, this.tokens.creator);
  }

  /** The lines the refund log holds: one per run of the refund tool (or of a Bash command that writes to it). */
  refunds(): string[] {
    return existsSync(this.refundLog)
      ? readFileSync(this.refundLog, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
      : [];
  }

  /** Stops every process and waits until each has exited, then removes the working directory. */
  async stop(): Promise<void> {
    await stopAll(this.#running);
    rmSync(this.workDir, { recursive: true, force: true });
  }
}

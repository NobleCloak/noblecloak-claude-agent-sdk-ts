/**
 * The claude-agent-sdk skill (`skills/claude-agent-sdk`): its two scripts and the files it ships. The scripts are
 * plain Node with no dependencies, so they are imported and called here, and `apply.mjs` is run once as a process.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..');
const SKILL = join(ROOT, 'skills/claude-agent-sdk');
const APPLY = join(SKILL, 'scripts/apply.mjs');
const PROPOSE = join(SKILL, 'scripts/propose.mjs');

type Json = Record<string, unknown>;

interface ApplyModule {
  plan(options: {
    project: string;
    source: string;
    force: boolean;
    dryRun: boolean;
    skipInstall: boolean;
  }): {
    files: { path: string; state: string }[];
    missing: [string, string, boolean][];
    install: string[];
    negateEnvExample: boolean;
  };
  parseArgs(argv: string[]): { project: string; source: string; force: boolean };
}
interface ProposeModule {
  buildProposal(plan: unknown, agentId: string): { proposal?: Json; problems?: string[] };
  validateProposal(proposal: unknown): string[];
  main(
    argv: string[],
    io?: {
      env?: Record<string, string | undefined>;
      fetch?: (url: string, init?: RequestInit) => Promise<Response>;
      out?: (line: string) => void;
      err?: (line: string) => void;
    }
  ): Promise<number>;
}

const apply = (await import(pathToFileURL(APPLY).href)) as ApplyModule;
const propose = (await import(pathToFileURL(PROPOSE).href)) as ProposeModule;

const PLAN = {
  agent: { principal_id: 'svc_1' },
  tools: [
    {
      tool_ref: 'ext:billing:issue_refund',
      input_schema: { type: 'object' },
      side_effect_level: 'external',
    },
  ],
  policies: [
    {
      role: 'baseline',
      tool: 'ext:billing:issue_refund',
      mode: 'ask',
      rationale: 'Money leaves the organisation, so a person approves each refund.',
      assessment: {
        side_effect_level: 'external',
        blast_radius: 'one_record',
        reversible: false,
        external_party: true,
        financial: true,
      },
    },
  ],
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'skill-cas-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const project = (dependencies: Record<string, string>): string => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies }));
  return dir;
};
const options = (over: Partial<{ source: string; force: boolean }> = {}) => ({
  project: dir,
  source: 'registry',
  force: false,
  dryRun: false,
  skipInstall: false,
  ...over,
});

describe('the files the skill ships', () => {
  it('has the files SKILL.md names', () => {
    for (const path of [
      'SKILL.md',
      'scripts/apply.mjs',
      'scripts/propose.mjs',
      'templates/governance.ts',
      'templates/worker.ts',
      'templates/log.ts',
      'templates/agent.json',
    ])
      expect(existsSync(join(SKILL, path)), path).toBe(true);
    expect(readdirSync(join(SKILL, 'templates')).sort()).toEqual([
      'agent.json',
      'governance.ts',
      'log.ts',
      'worker.ts',
    ]);
  });

  it('names itself and the adapter, and carries no mention of another framework', () => {
    const skill = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
    expect(skill).toMatch(/^name: claude-agent-sdk$/m);
    for (const file of ['SKILL.md', 'scripts/apply.mjs', 'scripts/propose.mjs'])
      expect(readFileSync(join(SKILL, file), 'utf8').toLowerCase(), file).not.toContain(
        'langgraph'
      );
    for (const file of ['governance.ts', 'worker.ts'])
      expect(readFileSync(join(SKILL, 'templates', file), 'utf8'), file).toContain(
        "'@noblecloak/claude-agent-sdk'"
      );
  });

  it('is not a workspace package, so it is neither installed nor packed', () => {
    expect(existsSync(join(SKILL, 'package.json'))).toBe(false);
  });
});

describe('apply.mjs', () => {
  it('refuses a project that does not use the Agent SDK', () => {
    project({ '@langchain/langgraph': '1.0.0' });
    expect(() => apply.plan(options())).toThrow(
      /does not depend on @anthropic-ai\/claude-agent-sdk/
    );
  });

  it('plans the four files, the env keys and the install for an Agent SDK project', () => {
    project({ '@anthropic-ai/claude-agent-sdk': '0.3.337' });
    const steps = apply.plan(options());
    expect(steps.files.map((f) => [f.path, f.state])).toEqual([
      [join('src', 'noblecloak', 'agent.json'), 'create'],
      [join('src', 'noblecloak', 'governance.ts'), 'create'],
      [join('src', 'noblecloak', 'log.ts'), 'create'],
      [join('src', 'noblecloak', 'worker.ts'), 'create'],
    ]);
    expect(steps.missing.map(([key]) => key)).toEqual([
      'NC_BASE_URL',
      'NOBLECLOAK_SP_CREDENTIALS',
      'NC_EXPECTED_PRINCIPAL',
      'NC_AUDIENCE',
    ]);
    expect(steps.install.slice(2)).toEqual(['@noblecloak/claude-agent-sdk', '@noblecloak/client']);
  });

  it('refuses to overwrite a changed file, keeps agent.json, and --force overwrites the rest', () => {
    project({ '@anthropic-ai/claude-agent-sdk': '0.3.337' });
    mkdirSync(join(dir, 'src', 'noblecloak'), { recursive: true });
    writeFileSync(join(dir, 'src/noblecloak/log.ts'), '// mine\n');
    writeFileSync(join(dir, 'src/noblecloak/agent.json'), '{"name":"a","id":"agent_1"}\n');
    expect(() => apply.plan(options())).toThrow(/src\/noblecloak\/log\.ts/);
    const steps = apply.plan(options({ force: true }));
    const state = (name: string): string | undefined =>
      steps.files.find((f) => f.path.endsWith(name))?.state;
    expect(state('log.ts')).toBe('conflict');
    expect(state('agent.json')).toBe('kept');
  });

  it('flags a .gitignore whose .env* rule would hide .env.example', () => {
    project({ '@anthropic-ai/claude-agent-sdk': '0.3.337' });
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n.env*\n');
    expect(apply.plan(options()).negateEnvExample).toBe(true);
    writeFileSync(join(dir, '.gitignore'), '.env*\n!.env.example\n');
    expect(apply.plan(options()).negateEnvExample).toBe(false);
  });

  it('--dry-run writes nothing, and a run with --skip-install writes the files', () => {
    project({ '@anthropic-ai/claude-agent-sdk': '0.3.337' });
    const run = (...args: string[]) =>
      spawnSync('node', [APPLY, '--project', dir, ...args], { encoding: 'utf8' });
    const dry = run('--dry-run');
    expect(dry.status, dry.stderr).toBe(0);
    expect(existsSync(join(dir, 'src'))).toBe(false);
    const real = run('--skip-install');
    expect(real.status, real.stderr).toBe(0);
    expect(readFileSync(join(dir, 'src/noblecloak/governance.ts'), 'utf8')).toBe(
      readFileSync(join(SKILL, 'templates/governance.ts'), 'utf8')
    );
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).toContain('NC_EXPECTED_PRINCIPAL=');
    expect(readFileSync(join(dir, '.env.example'), 'utf8')).not.toContain('NC_TOKEN');
  });

  it('rejects a flag it does not know and a flag without a value', () => {
    expect(() => apply.parseArgs(['--nope'])).toThrow(/unknown argument/);
    expect(() => apply.parseArgs(['--project'])).toThrow(/needs a value/);
  });
});

describe('propose.mjs', () => {
  const io = () => {
    const lines: string[] = [];
    return {
      lines,
      env: {} as Record<string, string | undefined>,
      out: (line: string) => lines.push(line),
      err: (line: string) => lines.push(line),
    };
  };
  const files = (agent: Json = { name: 'billing agent', id: null }): string => {
    mkdirSync(join(dir, 'src', 'noblecloak'), { recursive: true });
    writeFileSync(join(dir, 'src/noblecloak/agent.json'), JSON.stringify(agent));
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(PLAN));
    return plan;
  };

  it('builds a valid proposal from the plan and refuses what the contract refuses', () => {
    const built = propose.buildProposal(PLAN, 'agent_1');
    expect(propose.validateProposal(built.proposal)).toEqual([]);
    const bad = structuredClone(PLAN);
    bad.policies[0] = { ...bad.policies[0], mode: 'sometimes' } as (typeof PLAN.policies)[0];
    const refused = propose.buildProposal(bad, 'agent_1');
    expect(propose.validateProposal(refused.proposal)).toContainEqual(
      expect.stringContaining('mode must be one of')
    );
    expect(propose.buildProposal({ ...PLAN, agent: {} }, 'agent_1').problems).toContainEqual(
      expect.stringContaining('principal_id is required')
    );
  });

  it('a dry run describes the proposal and sends nothing', async () => {
    const plan = files();
    const run = io();
    const code = await propose.main(['--plan', plan, '--project', dir, '--dry-run'], {
      ...run,
      fetch: () => Promise.reject(new Error('a dry run must not send')),
    });
    expect(code).toBe(0);
    expect(run.lines.join('\n')).toContain('Register ext:billing:issue_refund');
    expect(run.lines.join('\n')).toContain('Nothing was sent');
  });

  it('refuses a missing user token, and a service principal token, before sending anything', async () => {
    const plan = files({ name: 'a', id: 'agent_1' });
    const base = { NC_BASE_URL: 'https://govern.example.test' };
    const none = io();
    expect(
      await propose.main(['--plan', plan, '--project', dir], {
        ...none,
        env: base,
        fetch: () => Promise.reject(new Error('must not send')),
      })
    ).toBe(3);
    const payload = Buffer.from(JSON.stringify({ principal_kind: 'service_principal' })).toString(
      'base64url'
    );
    const sp = io();
    expect(
      await propose.main(['--plan', plan, '--project', dir], {
        ...sp,
        env: { ...base, NC_PROPOSER_TOKEN: `h.${payload}.s` },
        fetch: () => Promise.reject(new Error('must not send')),
      })
    ).toBe(3);
  });

  it('opens the approval as the user, with the held continuation, and reports its id', async () => {
    const plan = files({ name: 'a', id: 'agent_1' });
    const seen: { url: string; method: string; body: Json | undefined }[] = [];
    const run = io();
    const code = await propose.main(['--plan', plan, '--project', dir], {
      ...run,
      env: { NC_BASE_URL: 'https://govern.example.test/', NC_PROPOSER_TOKEN: 'user-token' },
      fetch: (input, init) => {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined;
        seen.push({ url: input, method: init?.method ?? 'GET', body });
        const answer = input.includes('/v1/policies') ? { data: [] } : { data: { id: 'appr_1' } };
        return Promise.resolve(Response.json(answer, { status: 201 }));
      },
    });
    expect(code).toBe(0);
    const post = seen.find((call) => call.url.endsWith('/v1/approvals'));
    expect(post?.method).toBe('POST');
    expect(post?.body).toMatchObject({
      action: { tool_ref: 'tool:noblecloak:propose-policy-set' },
      continuation: { kind: 'mcp_held', delivery: 'held' },
    });
    expect(run.lines.join('\n')).toContain('Approval opened: appr_1');
  });

  it('declares the agent once with an idempotency key kept in agent.json, then writes its id', async () => {
    const plan = files();
    const keys: (string | undefined)[] = [];
    const answer = (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      if (input.endsWith('/v1/agents')) {
        keys.push(headers.get('idempotency-key') ?? undefined);
        return Promise.resolve(Response.json({ data: { id: 'agent_9' } }, { status: 201 }));
      }
      return Promise.resolve(Response.json({ data: { id: 'appr_1' } }, { status: 201 }));
    };
    const env = { NC_BASE_URL: 'https://govern.example.test', NC_PROPOSER_TOKEN: 'user-token' };
    const run = io();
    expect(
      await propose.main(['--plan', plan, '--project', dir], { ...run, env, fetch: answer })
    ).toBe(0);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    const kept = JSON.parse(readFileSync(join(dir, 'src/noblecloak/agent.json'), 'utf8')) as Json;
    expect(kept).toEqual({ name: 'billing agent', id: 'agent_9' });
  });

  it('refuses a baseline for a tool an everyone policy already governs, before opening anything', async () => {
    files({ name: 'a', id: 'agent_1' });
    const noTools = join(dir, 'plan2.json');
    writeFileSync(noTools, JSON.stringify({ ...PLAN, tools: [] }));
    const posts: string[] = [];
    const run = io();
    const code = await propose.main(['--plan', noTools, '--project', dir], {
      ...run,
      env: { NC_BASE_URL: 'https://govern.example.test', NC_PROPOSER_TOKEN: 'user-token' },
      fetch: (input, init) => {
        if (init?.method === 'POST') posts.push(input);
        return Promise.resolve(
          Response.json({
            data: [{ id: 'pol_1', subjects: [{ type: 'role', id: 'everyone' }] }],
          })
        );
      },
    });
    expect(code).toBe(2);
    expect(posts).toEqual([]);
    expect(run.lines.join('\n')).toContain('baseline_exists');
  });
});

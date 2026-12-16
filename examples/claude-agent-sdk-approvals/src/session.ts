/**
 * What the agent and the worker share: the governance, the tools the agent carries, and the options of its
 * session. The worker resumes the session the agent started, so both build their options here, the same way.
 */
import { appendFileSync } from 'node:fs';

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { HookCallback, Options, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { createGovernance, governedOptions } from '@noblecloak/claude-agent-sdk';
import type { Governance } from '@noblecloak/claude-agent-sdk';
import { z } from 'zod';

import { env } from './log.js';

/** The refund tool of the agent, by the name Claude Code knows it by: `mcp__<server>__<tool>`. */
export const REFUND_TOOL = 'mcp__billing__issue_refund';
/** Its name in the NobleCloak catalog. */
export const REFUND_REF = 'ext:billing:issue_refund';
/** The catalog name of Claude Code's own `Bash` tool in this example. */
export const BASH_REF = 'ext:claude-code:bash';

/** Which catalog tool each tool the agent can call stands for. */
export const TOOL_REFS: Readonly<Record<string, string>> = {
  [REFUND_TOOL]: REFUND_REF,
  Bash: BASH_REF,
};

/** What the person asks the agent. */
export const PROMPT = 'Refund order 1042 for 25 dollars with the issue_refund tool.';

/** Faults the example can inject into the decide hook, for the tests that show the gate fails closed. */
export type BreakHook = 'throw' | 'hang';

export interface SessionConfig {
  /** The session's working directory: the SDK finds a session to resume by it. */
  readonly workDir: string;
  /** The file the refund tool appends a line to when it runs. */
  readonly refundLog: string;
  readonly permissionMode: PermissionMode;
  /** Tools that need no permission prompt. */
  readonly allowedTools: readonly string[];
  readonly breakHook?: BreakHook | undefined;
  /** The matcher's timeout in seconds; the adapter's default (60) when unset. */
  readonly hookTimeoutSeconds?: number | undefined;
}

const PERMISSION_MODES: readonly string[] = [
  'default',
  'acceptEdits',
  'bypassPermissions',
  'plan',
  'dontAsk',
  'auto',
];

const isPermissionMode = (value: string): value is PermissionMode =>
  PERMISSION_MODES.includes(value);

/**
 * The session's configuration from the environment: `NC_WORK_DIR` and `NC_REFUND_LOG` are required;
 * `NC_PERMISSION_MODE` (default `default`), `NC_ALLOWED_TOOLS` (a comma list, default the refund tool),
 * `NC_BREAK_HOOK` (`throw` or `hang`) and `NC_HOOK_TIMEOUT_SECONDS` are optional.
 */
export function configFromEnv(): SessionConfig {
  const mode = process.env.NC_PERMISSION_MODE ?? 'default';
  if (!isPermissionMode(mode))
    throw new Error(`NC_PERMISSION_MODE ${mode} is not a permission mode`);
  const broken = process.env.NC_BREAK_HOOK;
  if (broken !== undefined && broken !== 'throw' && broken !== 'hang') {
    throw new Error(`NC_BREAK_HOOK ${broken} is neither throw nor hang`);
  }
  const timeout = process.env.NC_HOOK_TIMEOUT_SECONDS;
  return {
    workDir: env('NC_WORK_DIR'),
    refundLog: env('NC_REFUND_LOG'),
    permissionMode: mode,
    allowedTools: (process.env.NC_ALLOWED_TOOLS ?? REFUND_TOOL).split(',').filter((t) => t !== ''),
    breakHook: broken,
    hookTimeoutSeconds: timeout === undefined ? undefined : Number(timeout),
  };
}

/** The deployment, as the agent's service principal: the same governance in the agent and in the worker. */
export function governanceFromEnv(): Governance {
  const expectedPrincipal = process.env.NC_EXPECTED_PRINCIPAL;
  return createGovernance({
    baseUrl: env('NC_BASE_URL'),
    getToken: () => env('NC_TOKEN'),
    ...(expectedPrincipal === undefined ? {} : { expectedPrincipal }),
  });
}

/** The refund tool: it appends one line to the refund log, which is how the tests count how often it ran. */
function billingServer(refundLog: string): ReturnType<typeof createSdkMcpServer> {
  return createSdkMcpServer({
    name: 'billing',
    tools: [
      tool(
        'issue_refund',
        'Refund an order.',
        { order: z.string(), amount: z.number() },
        ({ order, amount }) => {
          appendFileSync(refundLog, `refunded ${order} ${String(amount)}\n`);
          return Promise.resolve({
            content: [{ type: 'text', text: `Refunded ${String(amount)} on order ${order}.` }],
          });
        }
      ),
    ],
  });
}

const throwing: HookCallback = () => Promise.reject(new Error('the decide hook failed'));
// A promise that never settles: the matcher's timeout is what ends it.
const hanging: HookCallback = () => new Promise(() => undefined);

/**
 * Replaces the callback of the decide hook and keeps its matcher: the `timeout` and `onFailure: 'block'`
 * `governedOptions` set. What happens to a call whose gate throws or never answers is then up to Claude Code.
 */
function breakDecideHook(options: Options, how: BreakHook): Options {
  const [matcher] = options.hooks?.PreToolUse ?? [];
  if (matcher === undefined) throw new Error('the options register no PreToolUse hook');
  return {
    ...options,
    hooks: {
      ...options.hooks,
      PreToolUse: [{ ...matcher, hooks: [how === 'throw' ? throwing : hanging] }],
    },
  };
}

/**
 * The options of the governed session: the refund tool, and every tool call behind the NobleCloak decide hook.
 * The worker calls this for the session it resumes, so the gate there is the one the session had.
 */
export function buildOptions(governance: Governance, config: SessionConfig): Options {
  const options = governedOptions(
    governance,
    {
      cwd: config.workDir,
      mcpServers: { billing: billingServer(config.refundLog) },
      allowedTools: [...config.allowedTools],
      permissionMode: config.permissionMode,
      ...(config.permissionMode === 'bypassPermissions'
        ? { allowDangerouslySkipPermissions: true }
        : {}),
      maxTurns: 8,
    },
    {
      toolRefs: TOOL_REFS,
      ...(config.hookTimeoutSeconds === undefined
        ? {}
        : { hookTimeoutSeconds: config.hookTimeoutSeconds }),
    }
  );
  return config.breakHook === undefined ? options : breakDecideHook(options, config.breakHook);
}

import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { createGovernance } from '@noblecloak/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildOptions,
  configFromEnv,
  governanceFromEnv,
  REFUND_REF,
  REFUND_TOOL,
  TOOL_REFS,
} from './session.js';
import type { SessionConfig } from './session.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const governance = createGovernance({
  baseUrl: 'https://govern.example.test',
  getToken: () => 'token',
});

const config: SessionConfig = {
  workDir: '/work',
  refundLog: '/work/refunds.log',
  permissionMode: 'default',
  allowedTools: [REFUND_TOOL],
};

const input = {
  hook_event_name: 'PreToolUse',
  session_id: 'session-1',
  transcript_path: '/tmp/session-1.jsonl',
  cwd: '/work',
  tool_name: REFUND_TOOL,
  tool_input: { order: '1', amount: 1 },
  tool_use_id: 'toolu_01',
} as HookInput;

const matcherOf = (options: ReturnType<typeof buildOptions>) => {
  const matcher = options.hooks?.PreToolUse?.[0];
  if (matcher === undefined) throw new Error('no PreToolUse matcher');
  return matcher;
};

describe('configFromEnv', () => {
  const required = { NC_WORK_DIR: '/work', NC_REFUND_LOG: '/work/refunds.log' };
  const stub = (values: Record<string, string>): void => {
    for (const [name, value] of Object.entries({
      NC_PERMISSION_MODE: '',
      NC_ALLOWED_TOOLS: '',
      NC_BREAK_HOOK: '',
      NC_HOOK_TIMEOUT_SECONDS: '',
      ...required,
      ...values,
    })) {
      if (value === '') vi.stubEnv(name, undefined);
      else vi.stubEnv(name, value);
    }
  };

  it('defaults to the default permission mode and the refund tool as the only allowed tool', () => {
    stub({});
    expect(configFromEnv()).toEqual({
      workDir: '/work',
      refundLog: '/work/refunds.log',
      permissionMode: 'default',
      allowedTools: [REFUND_TOOL],
      breakHook: undefined,
      hookTimeoutSeconds: undefined,
    });
  });

  it('reads the permission mode, the allowed tools, the injected fault and the timeout', () => {
    stub({
      NC_PERMISSION_MODE: 'bypassPermissions',
      NC_ALLOWED_TOOLS: 'Bash,Read',
      NC_BREAK_HOOK: 'hang',
      NC_HOOK_TIMEOUT_SECONDS: '2',
    });
    expect(configFromEnv()).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowedTools: ['Bash', 'Read'],
      breakHook: 'hang',
      hookTimeoutSeconds: 2,
    });
  });

  it('refuses a permission mode and a fault it does not know, and a missing working directory', () => {
    stub({ NC_PERMISSION_MODE: 'yolo' });
    expect(() => configFromEnv()).toThrow('NC_PERMISSION_MODE yolo is not a permission mode');
    stub({ NC_BREAK_HOOK: 'explode' });
    expect(() => configFromEnv()).toThrow('NC_BREAK_HOOK explode is neither throw nor hang');
    stub({ NC_WORK_DIR: '' });
    expect(() => configFromEnv()).toThrow('NC_WORK_DIR is not set');
  });
});

describe('governanceFromEnv', () => {
  it('needs the deployment address and a token', () => {
    vi.stubEnv('NC_BASE_URL', undefined);
    expect(() => governanceFromEnv()).toThrow('NC_BASE_URL is not set');
    vi.stubEnv('NC_BASE_URL', 'https://govern.example.test');
    vi.stubEnv('NC_EXPECTED_PRINCIPAL', 'svc_adapter');
    expect(governanceFromEnv().principal).toBeUndefined();
  });
});

describe('buildOptions', () => {
  it('puts the agent behind the decide hook, and names the catalog tool of each tool it carries', () => {
    const options = buildOptions(governance, config);
    const matcher = matcherOf(options);
    // The matcher of `governedOptions`: every tool, and a hook that fails blocks the call.
    expect(matcher).toMatchObject({ onFailure: 'block', timeout: 60 });
    expect(matcher.matcher).toBeUndefined();
    expect(options.allowedTools).toEqual([REFUND_TOOL]);
    expect(options.cwd).toBe('/work');
    expect(options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(TOOL_REFS[REFUND_TOOL]).toBe(REFUND_REF);
  });

  it('asks for the permission bypass only in bypassPermissions mode, and still registers the gate', () => {
    const options = buildOptions(governance, {
      ...config,
      permissionMode: 'bypassPermissions',
      allowedTools: ['Bash'],
    });
    expect(options).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      allowedTools: ['Bash'],
    });
    expect(matcherOf(options).hooks).toHaveLength(1);
  });

  it('passes the hook timeout on to the matcher', () => {
    expect(matcherOf(buildOptions(governance, { ...config, hookTimeoutSeconds: 3 })).timeout).toBe(
      3
    );
  });

  it('replaces only the callback of the decide hook when a fault is injected: the matcher keeps its block-on-failure', async () => {
    const signal = new AbortController().signal;
    const thrown = matcherOf(buildOptions(governance, { ...config, breakHook: 'throw' }));
    expect(thrown).toMatchObject({ onFailure: 'block', timeout: 60 });
    await expect(thrown.hooks[0]?.(input, 'toolu_01', { signal })).rejects.toThrow(
      'the decide hook failed'
    );

    const hung = matcherOf(
      buildOptions(governance, { ...config, breakHook: 'hang', hookTimeoutSeconds: 1 })
    );
    expect(hung).toMatchObject({ onFailure: 'block', timeout: 1 });
    const outcome = await Promise.race([
      hung.hooks[0]?.(input, 'toolu_01', { signal }),
      new Promise((resolve) =>
        setTimeout(() => {
          resolve('still waiting');
        }, 50)
      ),
    ]);
    expect(outcome).toBe('still waiting');
  });
});

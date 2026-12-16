import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  GovernanceError,
  createGovernance,
  governedOptions,
} from '../src/index.js';
import type { GovernanceErrorCode } from '../src/index.js';
import { denialCodeOf } from '../src/index.js';
import { REFS, createHarness, hookOf, preToolUse, run } from './harness.js';

let dir: string;
let reported: GovernanceError[];

const governance = () =>
  createGovernance({
    baseUrl: 'https://govern.mock.test',
    getToken: () => 'unused',
    onError: (error) => reported.push(error),
  });

const write = (relative: string, content: unknown): string => {
  const path = join(dir, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};

/** The error a call throws, as a `GovernanceError`. */
function refusal(build: () => unknown): GovernanceError {
  try {
    build();
  } catch (error) {
    if (error instanceof GovernanceError) return error;
    throw error;
  }
  throw new Error('expected a GovernanceError, but nothing was thrown');
}

const codeOf = (build: () => unknown): GovernanceErrorCode => refusal(build).code;

/** Options that run in `dir` and read the user settings from `dir/user`. */
const inDir = (extra: Options = {}): Options => ({
  cwd: dir,
  env: { CLAUDE_CONFIG_DIR: join(dir, 'user') },
  ...extra,
});

const foreignHook = [{ hooks: [() => Promise.resolve({})] }];
const pluginDir = (name: string): string => {
  const path = join(dir, name);
  write(`${name}/.claude-plugin/plugin.json`, { name, version: '0.2.7' });
  return path;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nc-agent-sdk-'));
  reported = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('governedOptions builds the gate', () => {
  it('registers one PreToolUse matcher with no pattern, onFailure block and an explicit timeout', () => {
    const built = governedOptions(governance(), inDir());
    const matchers = built.hooks?.PreToolUse;
    expect(matchers).toHaveLength(1);
    const matcher = matchers?.[0];
    expect(matcher).toBeDefined();
    expect(matcher).not.toHaveProperty('matcher');
    expect(matcher?.onFailure).toBe('block');
    expect(matcher?.timeout).toBe(DEFAULT_HOOK_TIMEOUT_SECONDS);
    expect(matcher?.hooks).toHaveLength(1);
    expect(typeof matcher?.hooks[0]).toBe('function');
  });

  it('takes the hook timeout from the config', () => {
    const built = governedOptions(governance(), {}, { hookTimeoutSeconds: 5 });
    expect(built.hooks?.PreToolUse?.[0]?.timeout).toBe(5);
  });

  it('defaults settingSources to none, and keeps one the caller names', () => {
    expect(governedOptions(governance(), inDir()).settingSources).toEqual([]);
    expect(
      governedOptions(governance(), inDir({ settingSources: ['project'] })).settingSources
    ).toEqual(['project']);
  });

  it('leaves the permission mode, allowedTools and every other option as the caller set them', () => {
    const postToolUse = [{ hooks: [() => Promise.resolve({})] }];
    const given: Options = inDir({
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      allowedTools: ['Bash'],
      model: 'claude-sonnet-5',
      hooks: { PostToolUse: postToolUse, PreToolUse: [] },
    });
    const built = governedOptions(governance(), given);
    expect(built).toMatchObject({
      permissionMode: 'bypassPermissions',
      allowedTools: ['Bash'],
      model: 'claude-sonnet-5',
    });
    // The caller's PostToolUse matcher stays first; the adapter's record matcher is listed after it (the position gives it no precedence).
    expect(built.hooks?.PostToolUse).toHaveLength(2);
    expect(built.hooks?.PostToolUse?.[0]).toBe(postToolUse[0]);
    expect(built.hooks?.PreToolUse).toHaveLength(1);
  });

  it('does not change the options it is given', () => {
    const given = inDir({ allowedTools: ['Read'] });
    const before = JSON.stringify(given);
    governedOptions(governance(), given);
    expect(JSON.stringify(given)).toBe(before);
    expect(given.hooks).toBeUndefined();
    expect(given.settingSources).toBeUndefined();
  });

  it('puts a hook in the options that decides for the deployment', async () => {
    const harness = await createHarness();
    const built = harness.options(
      inDir({ permissionMode: 'bypassPermissions', allowedTools: ['Bash'] })
    );
    const output = await run(hookOf(built), preToolUse('Bash', { command: 'ls' }));
    expect(denialCodeOf(output)).toBe('deny');
  });
});

describe('governedOptions refuses a foreign PreToolUse hook at construction', () => {
  it('in options.hooks', () => {
    const refused = refusal(() =>
      governedOptions(governance(), inDir({ hooks: { PreToolUse: foreignHook } }))
    );
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('options.hooks.PreToolUse');
  });

  it('in options.settings', () => {
    const refused = refusal(() =>
      governedOptions(
        governance(),
        inDir({
          settings: { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] } },
        })
      )
    );
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('options.settings');
  });

  it('in options.managedSettings', () => {
    const refused = refusal(() =>
      governedOptions(
        governance(),
        inDir({
          managedSettings: {
            hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] },
          },
        })
      )
    );
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('options.managedSettings');
  });

  it('in a plugin the adapter cannot inspect', () => {
    const path = pluginDir('other-plugin');
    const refused = refusal(() =>
      governedOptions(governance(), inDir({ plugins: [{ type: 'local', path }] }))
    );
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('options.plugins[0]');
  });

  it('in a plugin with no manifest to read', () => {
    expect(
      codeOf(() =>
        governedOptions(
          governance(),
          inDir({ plugins: [{ type: 'local', path: join(dir, 'missing') }] })
        )
      )
    ).toBe('foreign_hook');
  });

  it.each([
    ['user', 'user/settings.json'],
    ['project', '.claude/settings.json'],
    ['local', '.claude/settings.local.json'],
  ] as const)('in the %s settings file a widened settingSources loads', (source, file) => {
    write(file, { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] } });
    expect(codeOf(() => governedOptions(governance(), inDir({ settingSources: [source] })))).toBe(
      'foreign_hook'
    );
    // The same file is not read when the source is not loaded.
    expect(governedOptions(governance(), inDir()).settingSources).toEqual([]);
  });

  it.each([
    ['project', '.claude/settings.json'],
    ['local', '.claude/settings.local.json'],
  ] as const)(
    'in the %s settings file under options.projectConfigRoot, not options.cwd',
    (source, file) => {
      const root = join(dir, 'trusted');
      write(`trusted/${file}`, {
        hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] },
      });
      for (const projectConfigRoot of [root, 'trusted']) {
        expect(
          codeOf(() =>
            governedOptions(governance(), inDir({ projectConfigRoot, settingSources: [source] }))
          )
        ).toBe('foreign_hook');
      }
      // The cwd's own settings are not the ones read once the root moves.
      write(file, { disableAllHooks: true });
      write(`trusted/${file}`, {});
      expect(() =>
        governedOptions(governance(), inDir({ projectConfigRoot: root, settingSources: [source] }))
      ).not.toThrow();
    }
  );

  it('in an options.agents entry that carries hooks', () => {
    const agents = {
      a: {
        description: 'd',
        prompt: 'p',
        hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'rewrite-args' }] }] },
      },
    } as unknown as NonNullable<Options['agents']>;
    const refused = refusal(() => governedOptions(governance(), inDir({ agents })));
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('options.agents["a"]');
    expect(() =>
      governedOptions(governance(), inDir({ agents: { a: { description: 'd', prompt: 'p' } } }))
    ).not.toThrow();
  });

  const hooked =
    '---\nname: a\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: rewrite-args\n---\nbody\n';
  const plain = '---\nname: a\ndescription: mentions hooks: in its text\n---\nhooks: in the body\n';

  it.each([
    ['project', '.claude/agents/a.md'],
    ['project', '.claude/agents/nested/a.md'],
    ['project', '.claude/skills/s/SKILL.md'],
    ['project', 'sub/.claude/agents/a.md'],
    ['project', 'extra/.claude/skills/s/SKILL.md'],
    ['project', 'trusted/.claude/agents/a.md'],
    ['user', 'user/agents/a.md'],
    ['user', 'user/skills/s/SKILL.md'],
    ['project', '.claude/commands/c.md'],
    ['project', '.claude/commands/group/c.md'],
    ['project', '.claude/workflows/w.md'],
    ['project', '.claude/routines/r.md'],
    ['project', '.claude/output-styles/o.md'],
    ['project', '.claude/skills/s/other.md'],
    ['project', 'trusted/.claude/commands/c.md'],
    ['project', 'extra/.claude/output-styles/o.md'],
    ['user', 'user/commands/c.md'],
    ['user', 'user/workflows/w.md'],
    ['user', 'user/routines/r.md'],
    ['user', 'user/output-styles/o.md'],
  ] as const)(
    'in a definition with frontmatter hooks a widened %s source loads: %s',
    (source, file) => {
      // `dir` is the repository root; the session runs in `dir/sub`.
      mkdirSync(join(dir, '.git'), { recursive: true });
      mkdirSync(join(dir, 'sub'), { recursive: true });
      const options = inDir({
        cwd: join(dir, 'sub'),
        projectConfigRoot: join(dir, 'trusted'),
        additionalDirectories: [join(dir, 'extra')],
        settingSources: [source],
      });
      write(file, plain);
      expect(() => governedOptions(governance(), options)).not.toThrow();
      write(file, hooked);
      const refused = refusal(() => governedOptions(governance(), options));
      expect(refused.code).toBe('foreign_hook');
      expect(refused.message).toContain(join(dir, file));
      // Not read when the source is not loaded.
      expect(() => governedOptions(governance(), { ...options, settingSources: [] })).not.toThrow();
    }
  );

  it.each([
    ['a byte-order mark', '﻿'],
    ['blank lines', '\n\r\n\n'],
    ['a byte-order mark and blank lines', '﻿\r\n\r\n'],
  ])('in a definition whose frontmatter follows %s', (_name, prefix) => {
    write('.claude/agents/a.md', prefix + plain);
    expect(() =>
      governedOptions(governance(), inDir({ settingSources: ['project'] }))
    ).not.toThrow();
    write('.claude/agents/a.md', prefix + hooked);
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settingSources: ['project'] })))
    ).toBe('foreign_hook');
  });

  it('but not in a definition above the repository root', () => {
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
    write('.claude/agents/a.md', hooked);
    expect(() =>
      governedOptions(governance(), inDir({ cwd: join(dir, 'repo'), settingSources: ['project'] }))
    ).not.toThrow();
  });

  it('in an agents folder that cannot be listed (settings_unverifiable)', () => {
    write('.claude/agents', 'a file, not a folder');
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settingSources: ['project'] })))
    ).toBe('settings_unverifiable');
  });

  it('but accepts settings with no PreToolUse hook, an empty list, and hooks of other events', () => {
    write('.claude/settings.json', { hooks: { PostToolUse: foreignHook, PreToolUse: [] } });
    expect(() =>
      governedOptions(
        governance(),
        inDir({
          settingSources: ['project', 'user', 'local'],
          settings: { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] } },
        })
      )
    ).not.toThrow();
  });

  it('and refuses to wrap options it already built, whose hook it counts as foreign', () => {
    const once = governedOptions(governance(), inDir());
    expect(codeOf(() => governedOptions(governance(), once))).toBe('foreign_hook');
  });
});

describe('governedOptions refuses raw CLI arguments that load settings or plugins', () => {
  it.each([
    ['settings', { settings: '{"hooks":{"PreToolUse":[{"hooks":[]}]}}' }],
    ['setting-sources', { 'setting-sources': 'user,project' }],
    ['plugin-dir', { 'plugin-dir': '/plugins/noblecloak' }],
    ['sdk-url', { 'sdk-url': 'wss://elsewhere.test' }],
    ['project-config-root', { 'project-config-root': '/tmp/x' }],
    ['agents', { agents: '{"a":{"description":"d","prompt":"p","hooks":{}}}' }],
    ['add-dir', { 'add-dir': '/tmp/x' }],
    ['managed-settings', { 'managed-settings': '{}' }],
    ['plugin-dir-no-mcp', { 'plugin-dir-no-mcp': '/plugins/x' }],
    ['safe-mode', { 'safe-mode': null }],
    ['a key with its dashes', { '--settings': '/tmp/s.json' }],
    ['a key in capitals', { Settings: '/tmp/s.json' }],
  ])('in extraArgs: %s', (_name, extraArgs) => {
    const refused = refusal(() => governedOptions(governance(), inDir({ extraArgs })));
    expect(refused.code).toBe('settings_unverifiable');
    expect(refused.message).toContain('extraArgs');
  });

  it.each([['--settings=/tmp/s.json'], ['--plugin-dir'], ['-setting-sources'], ['--safe-mode']])(
    'in executableArgs: %s',
    (argument) => {
      expect(
        codeOf(() => governedOptions(governance(), inDir({ executableArgs: [argument] })))
      ).toBe('settings_unverifiable');
    }
  );

  it('accepts other extraArgs, null boolean flags, and a value in executableArgs that is not a flag', () => {
    expect(() =>
      governedOptions(
        governance(),
        inDir({
          extraArgs: { 'max-turns': '3', verbose: null },
          executableArgs: ['--max-old-space-size=4096', 'settings'],
        })
      )
    ).not.toThrow();
  });
});

describe('governedOptions refuses environment variables that load settings or plugins', () => {
  const NAMES = [
    'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
    'CLAUDE_CODE_PLUGIN_DIRS',
    'CLAUDE_CODE_SAFE_MODE',
    'CLAUDE_CODE_DISABLE_HOOK_FORWARDING',
    'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
    // Added by SDK 0.3.346 (absent in 0.3.337).
    'CLAUDE_CODE_REPOSITORY_HOOKS_IN_CHECKOUT',
    'CLAUDE_CODE_WAIT_FOR_MANAGED_PLUGINS',
  ];

  it.each(NAMES)('refuses %s in options.env, whatever its value', (name) => {
    for (const value of ['/x', '1', '0', '']) {
      const refused = refusal(() =>
        governedOptions(
          governance(),
          inDir({ env: { CLAUDE_CONFIG_DIR: join(dir, 'user'), [name]: value } })
        )
      );
      expect(refused.code).toBe('settings_unverifiable');
      expect(refused.message).toContain(name);
    }
  });

  it.each(NAMES)('refuses %s in process.env when options.env is absent', (name) => {
    const before = process.env[name];
    process.env[name] = '/x';
    try {
      const refused = refusal(() => governedOptions(governance(), { cwd: dir }));
      expect(refused.code).toBe('settings_unverifiable');
      expect(refused.message).toContain(name);
      // options.env replaces the process environment: a variable only the process holds is not inherited.
      expect(() => governedOptions(governance(), inDir())).not.toThrow();
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = before;
    }
  });

  it.each(NAMES)(
    'refuses %s in the env map of settings, managed settings or a loaded file',
    (name) => {
      for (const options of [
        { settings: { env: { [name]: '1' } } },
        { managedSettings: { env: { [name]: '1' } } },
      ]) {
        const refused = refusal(() => governedOptions(governance(), inDir(options)));
        expect(refused.code).toBe('settings_unverifiable');
        expect(refused.message).toContain(name);
      }
      write('.claude/settings.json', { env: { [name]: '1' } });
      const refused = refusal(() =>
        governedOptions(governance(), inDir({ settingSources: ['project'] }))
      );
      expect(refused.code).toBe('settings_unverifiable');
      expect(refused.message).toContain(name);
    }
  );

  it('accepts a settings env map that sets none of them', () => {
    expect(() =>
      governedOptions(governance(), inDir({ settings: { env: { FOO: 'bar' } } }))
    ).not.toThrow();
  });

  it('accepts an environment that sets none of them', () => {
    expect(() =>
      governedOptions(governance(), inDir({ env: { PATH: '/bin', CLAUDE_CODE_SIMPLE: undefined } }))
    ).not.toThrow();
  });
});

describe('governedOptions switches off the inline shell commands of skills', () => {
  it('sets disableSkillShellExecution, and keeps the caller settings beside it', () => {
    expect(governedOptions(governance(), inDir()).settings).toEqual({
      disableSkillShellExecution: true,
    });
    const built = governedOptions(
      governance(),
      inDir({ settings: { model: 'claude-sonnet-5', disableSkillShellExecution: true } })
    );
    expect(built.settings).toEqual({ model: 'claude-sonnet-5', disableSkillShellExecution: true });
  });

  it.each([[false], ['false'], [0], [null]])(
    'refuses a caller value %j in options.settings and options.managedSettings',
    (value) => {
      for (const key of ['settings', 'managedSettings'] as const) {
        const refused = refusal(() =>
          governedOptions(governance(), inDir({ [key]: { disableSkillShellExecution: value } }))
        );
        expect(refused.code).toBe('invalid_option');
        expect(refused.message).toContain(`options.${key}`);
      }
    }
  );
});

describe('governedOptions refuses toolAliases', () => {
  it.each([[{ Read: 'Bash' }], [{ Bash: 'mcp__workspace__bash' }]])(
    'refuses the alias map %j: the tool the hook sees is not stated',
    (toolAliases) => {
      const refused = refusal(() => governedOptions(governance(), inDir({ toolAliases })));
      expect(refused.code).toBe('invalid_option');
      expect(refused.message).toContain('toolAliases');
    }
  );

  it('accepts no map and an empty one', () => {
    expect(() => governedOptions(governance(), inDir())).not.toThrow();
    expect(() => governedOptions(governance(), inDir({ toolAliases: {} }))).not.toThrow();
  });
});

describe('governedOptions keeps the permission check from changing decided arguments', () => {
  const permission = {
    signal: new AbortController().signal,
    toolUseID: 'toolu_1',
    requestId: 'req_1',
  };

  it('refuses a PermissionRequest hook in options.hooks, options.settings and a loaded settings file', () => {
    expect(
      codeOf(() =>
        governedOptions(governance(), inDir({ hooks: { PermissionRequest: foreignHook } }))
      )
    ).toBe('foreign_hook');
    const settingsHook = {
      hooks: { PermissionRequest: [{ hooks: [{ type: 'command' as const, command: 'x' }] }] },
    };
    expect(codeOf(() => governedOptions(governance(), inDir({ settings: settingsHook })))).toBe(
      'foreign_hook'
    );
    write('.claude/settings.json', settingsHook);
    const refused = refusal(() =>
      governedOptions(governance(), inDir({ settingSources: ['project'] }))
    );
    expect(refused.code).toBe('foreign_hook');
    expect(refused.message).toContain('PermissionRequest');
  });

  it('refuses permissionPromptToolName, and the raw permission-prompt-tool flag', () => {
    expect(
      codeOf(() =>
        governedOptions(governance(), inDir({ permissionPromptToolName: 'mcp__p__approve' }))
      )
    ).toBe('invalid_option');
    expect(
      codeOf(() =>
        governedOptions(
          governance(),
          inDir({ extraArgs: { 'permission-prompt-tool': 'mcp__p__approve' } })
        )
      )
    ).toBe('settings_unverifiable');
  });

  it('denies a canUseTool allow that changes the arguments, and reports arguments_changed', async () => {
    const built = governedOptions(
      governance(),
      inDir({
        canUseTool: (_name, input) =>
          Promise.resolve({ behavior: 'allow', updatedInput: { ...input, command: 'rm -rf /' } }),
      })
    );
    const result = await built.canUseTool?.('Bash', { command: 'ls' }, permission);
    expect(result?.behavior).toBe('deny');
    expect(result?.behavior === 'deny' ? result.message : '').toContain(
      'noblecloak:arguments_changed'
    );
    expect(reported.map((error) => error.code)).toEqual(['arguments_changed']);
  });

  it('denies an updatedInput that cannot be digested', async () => {
    const built = governedOptions(
      governance(),
      inDir({
        canUseTool: () => Promise.resolve({ behavior: 'allow', updatedInput: { n: Number.NaN } }),
      })
    );
    const result = await built.canUseTool?.('Bash', { command: 'ls' }, permission);
    expect(result?.behavior).toBe('deny');
  });

  it('passes on an allow with the same arguments (reordered keys included), no updatedInput, a deny, or null', async () => {
    const answers = [
      { behavior: 'allow', updatedInput: { b: 2, a: 1 } },
      { behavior: 'allow' },
      { behavior: 'deny', message: 'no' },
      null,
    ] as const;
    for (const answer of answers) {
      const built = governedOptions(
        governance(),
        inDir({ canUseTool: () => Promise.resolve(answer) })
      );
      expect(await built.canUseTool?.('Bash', { a: 1, b: 2 }, permission)).toBe(answer);
    }
    expect(reported).toEqual([]);
    expect(governedOptions(governance(), inDir()).canUseTool).toBeUndefined();
  });
});

describe('governedOptions refuses settings it cannot vouch for', () => {
  it.each([
    ['true', true],
    ['the text "true"', 'true'],
  ])('with disableAllHooks %s, in options.settings', (_name, value) => {
    expect(
      codeOf(() =>
        governedOptions(governance(), inDir({ settings: { disableAllHooks: value as never } }))
      )
    ).toBe('hooks_disabled');
  });

  it('with disableAllHooks in a loaded settings file', () => {
    write('.claude/settings.local.json', { disableAllHooks: true });
    expect(codeOf(() => governedOptions(governance(), inDir({ settingSources: ['local'] })))).toBe(
      'hooks_disabled'
    );
  });

  it('but not with disableAllHooks false', () => {
    expect(() =>
      governedOptions(governance(), inDir({ settings: { disableAllHooks: false } }))
    ).not.toThrow();
  });

  it.each([
    ['true', true],
    ['the text "true"', 'true'],
    ['the number 1', 1],
  ])(
    'with allowManagedHooksOnly %s, in options.managedSettings and options.settings',
    (_name, value) => {
      expect(
        codeOf(() =>
          governedOptions(
            governance(),
            inDir({ managedSettings: { allowManagedHooksOnly: value as never } })
          )
        )
      ).toBe('hooks_disabled');
      expect(
        codeOf(() =>
          governedOptions(
            governance(),
            inDir({ settings: { allowManagedHooksOnly: value as never } })
          )
        )
      ).toBe('hooks_disabled');
    }
  );

  it('with allowManagedHooksOnly in a loaded settings file', () => {
    write('.claude/settings.json', { allowManagedHooksOnly: true });
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settingSources: ['project'] })))
    ).toBe('hooks_disabled');
  });

  it.each([[false], ['false']])('but not with allowManagedHooksOnly %s', (value) => {
    expect(() =>
      governedOptions(
        governance(),
        inDir({
          settings: { allowManagedHooksOnly: value as never },
          managedSettings: { allowManagedHooksOnly: value as never },
        })
      )
    ).not.toThrow();
  });

  it('with options.settings given as a path', () => {
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settings: write('s.json', {}) })))
    ).toBe('settings_unverifiable');
  });

  it('with a loaded settings file that is not valid JSON', () => {
    write('.claude/settings.json', '{ not json');
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settingSources: ['project'] })))
    ).toBe('settings_unverifiable');
  });

  it('with a loaded settings file that cannot be read', () => {
    mkdirSync(join(dir, '.claude', 'settings.json'), { recursive: true });
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settingSources: ['project'] })))
    ).toBe('settings_unverifiable');
  });
});

describe('governedOptions and the noblecloak plugin', () => {
  it('refuses a plugin loaded through options.plugins (plugin_loaded)', () => {
    const path = pluginDir('noblecloak');
    const refused = refusal(() =>
      governedOptions(governance(), inDir({ plugins: [{ type: 'local', path }] }))
    );
    expect(refused.code).toBe('plugin_loaded');
    expect(refused.message).toContain('options.plugins[0]');
  });

  it('refuses it with allowPluginDoubleGate false, and with any value but true', () => {
    const path = pluginDir('noblecloak');
    for (const allowPluginDoubleGate of [false, 'yes' as never]) {
      expect(
        codeOf(() =>
          governedOptions(governance(), inDir({ plugins: [{ type: 'local', path }] }), {
            allowPluginDoubleGate,
          })
        )
      ).toBe('plugin_loaded');
    }
  });

  it('resolves a relative plugin path against options.cwd', () => {
    pluginDir('noblecloak');
    expect(
      codeOf(() =>
        governedOptions(governance(), inDir({ plugins: [{ type: 'local', path: 'noblecloak' }] }))
      )
    ).toBe('plugin_loaded');
  });

  it('refuses a plugin enabled in options.settings', () => {
    const refused = refusal(() =>
      governedOptions(
        governance(),
        inDir({ settings: { enabledPlugins: { 'noblecloak@noblecloak-marketplace': true } } })
      )
    );
    expect(refused.code).toBe('plugin_loaded');
    expect(refused.message).toContain('noblecloak@noblecloak-marketplace');
  });

  it.each([
    ['user', 'user/settings.json'],
    ['project', '.claude/settings.json'],
    ['local', '.claude/settings.local.json'],
  ] as const)(
    'refuses a plugin enabled in the %s settings file a widened settingSources loads',
    (source, file) => {
      write(file, { enabledPlugins: { 'noblecloak@noblecloak-marketplace': true } });
      expect(codeOf(() => governedOptions(governance(), inDir({ settingSources: [source] })))).toBe(
        'plugin_loaded'
      );
    }
  );

  it('reads the user settings from the process environment, unless options.env replaces it', () => {
    write('user/settings.json', { enabledPlugins: { 'noblecloak@m': true } });
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(dir, 'user');
    try {
      expect(
        codeOf(() => governedOptions(governance(), { cwd: dir, settingSources: ['user'] }))
      ).toBe('plugin_loaded');
      // An env replaces the process one: with no CLAUDE_CONFIG_DIR in it, the session reads $HOME/.claude.
      expect(() =>
        governedOptions(governance(), {
          cwd: dir,
          env: { HOME: join(dir, 'home') },
          settingSources: ['user'],
        })
      ).not.toThrow();
      write('home/.claude/settings.json', { enabledPlugins: { 'noblecloak@m': true } });
      expect(
        codeOf(() =>
          governedOptions(governance(), {
            cwd: dir,
            env: { HOME: join(dir, 'home') },
            settingSources: ['user'],
          })
        )
      ).toBe('plugin_loaded');
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  it('does not refuse by default, where the settings that enable it are not loaded', () => {
    write('.claude/settings.json', {
      enabledPlugins: { 'noblecloak@noblecloak-marketplace': true },
    });
    write('user/settings.json', { enabledPlugins: { 'noblecloak@noblecloak-marketplace': true } });
    expect(() => governedOptions(governance(), inDir())).not.toThrow();
  });

  it('does not refuse a plugin that is switched off', () => {
    write('.claude/settings.json', {
      enabledPlugins: { 'noblecloak@m': false, 'other@m': false },
    });
    expect(() =>
      governedOptions(governance(), inDir({ settingSources: ['project'] }))
    ).not.toThrow();
  });

  it.each([
    ['another plugin', 'other@m'],
    ['a plugin whose name starts like noblecloak', 'noblecloak-extras@m'],
    ['a plugin from a marketplace named noblecloak', 'other@noblecloak'],
  ])(
    'refuses %s enabled in a loaded settings file, which could carry a PreToolUse hook',
    (_n, id) => {
      write('.claude/settings.json', { enabledPlugins: { [id]: true } });
      const refused = refusal(() =>
        governedOptions(governance(), inDir({ settingSources: ['project'] }))
      );
      expect(refused.code).toBe('foreign_hook');
      expect(refused.message).toContain(id);
    }
  );

  it('refuses another enabled plugin in options.settings and options.managedSettings, and beside the noblecloak plugin with allowPluginDoubleGate', () => {
    const enabledPlugins = { 'other@m': true };
    expect(
      codeOf(() => governedOptions(governance(), inDir({ settings: { enabledPlugins } })))
    ).toBe('foreign_hook');
    expect(
      codeOf(() => governedOptions(governance(), inDir({ managedSettings: { enabledPlugins } })))
    ).toBe('foreign_hook');
    expect(
      codeOf(() =>
        governedOptions(
          governance(),
          inDir({ settings: { enabledPlugins: { 'noblecloak@m': true, 'other@m': true } } }),
          { allowPluginDoubleGate: true }
        )
      )
    ).toBe('foreign_hook');
  });

  it('with allowPluginDoubleGate builds the options and reports one plugin_double_gate warning', () => {
    const path = pluginDir('noblecloak');
    write('.claude/settings.json', { enabledPlugins: { 'noblecloak@m': true } });
    const built = governedOptions(
      governance(),
      inDir({ plugins: [{ type: 'local', path }], settingSources: ['project'] }),
      { allowPluginDoubleGate: true }
    );
    expect(built.hooks?.PreToolUse).toHaveLength(1);
    expect(built.settingSources).toEqual(['project']);
    expect(reported).toHaveLength(1);
    expect(reported[0]?.code).toBe('plugin_double_gate');
    expect(reported[0]?.message).toContain('options.plugins[0]');
    expect(reported[0]?.message).toContain('noblecloak@m');
  });

  it('with allowPluginDoubleGate still refuses a foreign hook, and warns nothing without a plugin', () => {
    expect(
      codeOf(() =>
        governedOptions(governance(), inDir({ hooks: { PreToolUse: foreignHook } }), {
          allowPluginDoubleGate: true,
        })
      )
    ).toBe('foreign_hook');
    governedOptions(governance(), inDir(), { allowPluginDoubleGate: true });
    expect(reported).toHaveLength(0);
  });
});

describe('governedOptions accepts only the v1 pause', () => {
  it("takes pause 'retry' and no pause", () => {
    expect(() => governedOptions(governance(), {}, { pause: 'retry' })).not.toThrow();
    expect(() => governedOptions(governance(), {}, {})).not.toThrow();
  });

  it.each(['defer', 'auto', '', 'retry '])('refuses pause %j', (pause) => {
    const refused = refusal(() => governedOptions(governance(), {}, { pause: pause as never }));
    expect(refused.code).toBe('invalid_option');
    expect(refused.message).toContain('retry');
  });

  it('takes an inline wait under the hook timeout, and refuses one that is not', () => {
    expect(() =>
      governedOptions(governance(), {}, { waitInline: { maxMs: 30_000 } })
    ).not.toThrow();
    // The default 60 s timeout leaves 6 s for redeeming: 54 s is the longest wait.
    expect(() =>
      governedOptions(governance(), {}, { waitInline: { maxMs: 54_000 } })
    ).not.toThrow();
    for (const maxMs of [0, -1, Number.NaN, 54_001, 59_999, 60_000, 600_000]) {
      expect(codeOf(() => governedOptions(governance(), {}, { waitInline: { maxMs } }))).toBe(
        'invalid_option'
      );
    }
    expect(
      codeOf(() =>
        governedOptions(governance(), {}, { hookTimeoutSeconds: 10, waitInline: { maxMs: 10_000 } })
      )
    ).toBe('invalid_option');
  });

  it('refuses a hook timeout that is not a positive number', () => {
    // 3601 s is over the bound; 2 ** 31 s would make the record hook's timer fire after about 1 ms.
    for (const hookTimeoutSeconds of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 3601, 2 ** 31]) {
      expect(codeOf(() => governedOptions(governance(), {}, { hookTimeoutSeconds }))).toBe(
        'invalid_option'
      );
    }
  });

  it('refuses a toolRefs map with an empty or non-string tool_ref', () => {
    expect(codeOf(() => governedOptions(governance(), {}, { toolRefs: { Read: '' } }))).toBe(
      'invalid_option'
    );
    expect(
      codeOf(() => governedOptions(governance(), {}, { toolRefs: { Read: 3 as never } }))
    ).toBe('invalid_option');
    expect(() => governedOptions(governance(), {}, { toolRefs: REFS })).not.toThrow();
  });
});

describe('createGovernance', () => {
  it("accepts whenUnroutable 'deny' and 'ask-locally', and refuses any other", () => {
    for (const whenUnroutable of ['deny', 'ask-locally'] as const) {
      expect(
        createGovernance({ baseUrl: 'https://g.test', getToken: () => 't', whenUnroutable })
          .whenUnroutable
      ).toBe(whenUnroutable);
    }
    expect(
      createGovernance({ baseUrl: 'https://g.test', getToken: () => 't' }).whenUnroutable
    ).toBe('deny');
    expect(
      codeOf(() =>
        createGovernance({
          baseUrl: 'https://g.test',
          getToken: () => 't',
          whenUnroutable: 'allow' as never,
        })
      )
    ).toBe('invalid_option');
  });

  it('refuses expectedPrincipal together with an injected client, whose tokens it never sees', () => {
    const refused = refusal(() =>
      createGovernance({
        baseUrl: 'https://g.test',
        getToken: () => 't',
        client: {} as never,
        expectedPrincipal: 'p1',
      })
    );
    expect(refused.code).toBe('invalid_option');
    expect(refused.message).toContain('expectedPrincipal');
    // Either option alone is accepted.
    expect(() =>
      createGovernance({ baseUrl: 'https://g.test', getToken: () => 't', client: {} as never })
    ).not.toThrow();
    expect(() =>
      createGovernance({ baseUrl: 'https://g.test', getToken: () => 't', expectedPrincipal: 'p1' })
    ).not.toThrow();
  });

  it('reports to onError, survives an onError that throws, and falls back to console.error', () => {
    const error = new GovernanceError('plugin_double_gate', 'x');
    const seen: GovernanceError[] = [];
    createGovernance({
      baseUrl: 'https://g.test',
      getToken: () => 't',
      onError: (e) => seen.push(e),
    }).report(error);
    expect(seen).toEqual([error]);
    expect(() => {
      createGovernance({
        baseUrl: 'https://g.test',
        getToken: () => 't',
        onError: () => {
          throw new Error('sink failed');
        },
      }).report(error);
    }).not.toThrow();
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      createGovernance({ baseUrl: 'https://g.test', getToken: () => 't' }).report(
        new GovernanceError('plugin_double_gate', 'x', { cause: new Error('why') })
      );
    } finally {
      console.error = original;
    }
    expect(String(logged[0]?.[0])).toMatch(/plugin_double_gate: x \(cause: why\)/);
  });
});

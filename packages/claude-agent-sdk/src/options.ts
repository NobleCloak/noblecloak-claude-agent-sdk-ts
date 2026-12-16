/**
 * `governedOptions`: builds the SDK `Options` that put every tool call behind the decide hook, and refuses
 * the options it cannot make safe. Refusals are thrown at construction as a `GovernanceError`, never at the
 * first tool call.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { argDigest } from '@noblecloak/client';
import type { JsonValue } from '@noblecloak/client';
import type {
  CanUseTool,
  HookCallbackMatcher,
  Options,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';

import { redeemMarginMs } from './approval.js';
import { GovernanceError, messageOf } from './errors.js';
import type { Governance } from './governance.js';
import {
  createDecideHook,
  DEFAULT_HOOK_TIMEOUT_SECONDS,
  markGovernedMatcher,
  markGuardedCanUseTool,
  MAX_HOOK_TIMEOUT_SECONDS,
} from './hook.js';
import { createRecordHook, recordDeadlineMs } from './record.js';
import type { ToolRefs } from './tool-refs.js';

export { DEFAULT_HOOK_TIMEOUT_SECONDS };

/** The name the noblecloak Claude Code plugin has in its manifest and in an `enabledPlugins` id. */
const NOBLECLOAK_PLUGIN = 'noblecloak';

export interface GovernedOptionsConfig {
  /** The `tool_ref` of each tool name; see `ToolRefs`. Default: the plugin's scheme (`defaultToolRef`). */
  readonly toolRefs?: ToolRefs;
  /**
   * How a call that needs approval waits for it. v1 accepts only `'retry'` (the default): the call is denied
   * with the approval id in the reason (`approvalIdOf`), and the call the model makes again is decided on its
   * own. `'defer'` and `'auto'` are refused.
   */
  readonly pause?: 'retry';
  /**
   * The inline wait: how long, at most, the hook blocks on a pending approval. Unset (the default), it does not
   * wait. An approval approved within `maxMs` is verified, guarded against replay and consumed, and the call is
   * allowed; a timeout, a rejection, an expiry or a withdrawal denies the call with the approval id. Only with
   * it does the hook redeem an approval; an approval already approved when the decide answers is denied with
   * its id otherwise. The wait also ends, counted from the start of the hook, `redeemMarginMs` before the hook
   * timeout (a tenth of it, at most 10 s), so the decide request does not eat the time redeeming needs. Must be
   * positive and at most the hook timeout less that margin, or `governedOptions` throws `invalid_option`.
   */
  readonly waitInline?: { readonly maxMs: number };
  /** The matcher's timeout in seconds, at most 3600 (more is refused with `invalid_option`). Default `DEFAULT_HOOK_TIMEOUT_SECONDS`. */
  readonly hookTimeoutSeconds?: number;
  /**
   * Lets a session that loads the noblecloak Claude Code plugin through `settingSources`, `settings` or
   * `plugins` start. Both gates then decide and audit every call, and a `plugin_double_gate` warning goes to
   * the governance `onError`. Default `false`: such a session is refused with `plugin_loaded`.
   */
  readonly allowPluginDoubleGate?: boolean;
}

const refuse = (code: GovernanceError['code'], message: string): GovernanceError =>
  new GovernanceError(code, message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A `PreToolUse` entry that is present and not an empty list. */
const hasEntries = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;

/**
 * A `PermissionRequest` hook answers the permission check Claude Code runs after the gate's allow when a rule
 * objects or the mode requires it, and its allow can carry `updatedInput`: arguments governance never decided.
 */
const PERMISSION_REQUEST_REFUSAL = (label: string): string =>
  `${label} holds a PermissionRequest hook, which can change the arguments of a call after governance decided it. Remove it; a canUseTool passed in the options is accepted, and an argument change it makes is denied.`;

/** What reading one place's settings found. */
interface Inspection {
  /** Where the noblecloak plugin is loaded from, in the words of the warning. */
  readonly pluginSources: string[];
}

/**
 * Inspects one settings object (inline, managed or read from a file) for a `PreToolUse` hook, a switch that
 * turns hooks off, and the plugins in `enabledPlugins`: the noblecloak plugin is recorded in `found`, and any
 * other plugin that is not switched off is refused, because its hooks cannot be read.
 */
function inspectSettings(label: string, settings: unknown, found: Inspection): void {
  if (!isRecord(settings)) return;
  const { hooks, disableAllHooks, allowManagedHooksOnly, enabledPlugins, env } = settings;
  // A settings `env` map can set the same variables as the process environment; it is refused the same way.
  if (isRecord(env)) {
    for (const name of CONFIG_ENV_VARS) {
      if (env[name] !== undefined) {
        throw refuse(
          'settings_unverifiable',
          `${label} sets the environment variable ${name} in its env map. It can load settings or plugins, or change which hooks run, in a way the adapter cannot inspect, so the adapter refuses it.`
        );
      }
    }
  }
  if (isRecord(hooks) && hasEntries(hooks.PreToolUse)) {
    throw refuse(
      'foreign_hook',
      `${label} holds a PreToolUse hook. The adapter refuses to start beside another PreToolUse hook: the SDK's merge of their updatedInput is undocumented, so a second hook could rewrite the arguments after the decision.`
    );
  }
  if (isRecord(hooks) && hasEntries(hooks.PermissionRequest)) {
    throw refuse('foreign_hook', PERMISSION_REQUEST_REFUSAL(label));
  }
  // `false` and the text "false" are the only values that leave hooks on.
  if (disableAllHooks !== undefined && disableAllHooks !== false && disableAllHooks !== 'false') {
    throw refuse(
      'hooks_disabled',
      `${label} sets disableAllHooks. The SDK documents that it switches off the hooks of settings files and plugins, not callback hooks such as the gate, but that has not been verified against a live session, so the adapter refuses it.`
    );
  }
  // sdk.d.ts documents `disableAllHooks: true` as binding like `allowManagedHooksOnly: true`, which blocks
  // non-managed hooks; whether the gate counts as one has not been verified against a live session, so the
  // adapter refuses it the same way, in every place it can be set.
  if (
    allowManagedHooksOnly !== undefined &&
    allowManagedHooksOnly !== false &&
    allowManagedHooksOnly !== 'false'
  ) {
    throw refuse(
      'hooks_disabled',
      `${label} sets allowManagedHooksOnly. The SDK documents that it blocks every hook that is not managed, and that disableAllHooks binds as it does, but it has not been verified against a live session that the gate keeps running, so the adapter refuses it.`
    );
  }
  if (isRecord(enabledPlugins)) {
    for (const [id, value] of Object.entries(enabledPlugins)) {
      // `false` is the one value that leaves a listed plugin off; any other is treated as loaded.
      if (value === false) continue;
      if (id.split('@')[0] === NOBLECLOAK_PLUGIN) {
        found.pluginSources.push(`${label} enables ${id}`);
      } else {
        throw refuse(
          'foreign_hook',
          `${label} enables the plugin ${id}, which the adapter cannot inspect, and a plugin can carry a PreToolUse hook. Switch it off, or keep settingSources empty.`
        );
      }
    }
  }
}

/**
 * The settings file a source reads, or undefined when its location is unknown. `projectRoot` is where the
 * project and local settings come from: `options.projectConfigRoot` when it is set, else `options.cwd`.
 */
function settingsFile(
  source: SettingSource,
  projectRoot: string,
  configDir: string
): string | undefined {
  switch (source) {
    case 'user':
      return join(configDir, 'settings.json');
    case 'project':
      return join(projectRoot, '.claude', 'settings.json');
    case 'local':
      return join(projectRoot, '.claude', 'settings.local.json');
    default:
      return undefined;
  }
}

/** The parsed JSON of a file, `undefined` when it does not exist; any other failure is `settings_unverifiable`. */
function readJson(path: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new GovernanceError(
      'settings_unverifiable',
      `${label} (${path}) could not be read, so the adapter cannot tell what hooks or plugins it holds: ${messageOf(error)}`,
      { cause: error }
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new GovernanceError(
      'settings_unverifiable',
      `${label} (${path}) is not valid JSON, so the adapter cannot tell what hooks or plugins it holds.`,
      { cause: error }
    );
  }
}

/** The name in a local plugin's manifest, or undefined when there is no readable manifest. */
function pluginName(cwd: string, path: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(resolve(cwd, path, '.claude-plugin', 'plugin.json'), 'utf8')
    );
    return isRecord(manifest) && typeof manifest.name === 'string' ? manifest.name : undefined;
  } catch {
    return undefined;
  }
}

/** The entries of a directory, recursively, or none when it does not exist; any other failure is `settings_unverifiable`. */
function listFiles(directory: string, label: string): string[] {
  try {
    return readdirSync(directory, { recursive: true, encoding: 'utf8' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new GovernanceError(
      'settings_unverifiable',
      `${label} (${directory}) could not be listed, so the adapter cannot tell what hooks it holds: ${messageOf(error)}`,
      { cause: error }
    );
  }
}

/**
 * A frontmatter that declares a top-level `hooks` key, quoted or not. The block may follow a byte-order mark
 * and blank lines, which `readFileSync` does not strip (`\s` matches U+FEFF); the adapter does not assume
 * Claude Code is as strict.
 */
const FRONTMATTER = /^\s*---\r?\n([\s\S]*?)\r?\n---/;
const HOOKS_KEY = /^["']?hooks["']?\s*:/m;

/**
 * The `.claude` config trees sdk.d.ts lists for `projectConfigRoot` (commands, agents, skills, workflows,
 * routines, output-styles). Which of them can declare hooks in frontmatter is not documented, so each is read:
 * a tree that declares none costs only the scan.
 */
const CONFIG_TREES: readonly string[] = [
  'commands',
  'agents',
  'skills',
  'workflows',
  'routines',
  'output-styles',
];

/**
 * Refuses a Markdown file anywhere under a config tree (`<root>/<tree>/**\/*.md`, `CONFIG_TREES`) whose
 * frontmatter declares `hooks`: Claude Code may load those hooks beside the gate, and the adapter does not
 * parse them, so it refuses any, whatever their event. Only `.md` files are read; a tree entry in another
 * format is not scanned.
 */
function inspectDefinitions(root: string, label: string): void {
  for (const kind of CONFIG_TREES) {
    const directory = join(root, kind);
    for (const file of listFiles(directory, `the ${label} ${kind} folder`).filter((name) =>
      name.endsWith('.md')
    )) {
      const path = join(directory, file);
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (error) {
        // A folder named like a definition file is not one.
        if ((error as NodeJS.ErrnoException).code === 'EISDIR') continue;
        throw new GovernanceError(
          'settings_unverifiable',
          `The ${label} definition ${path} could not be read, so the adapter cannot tell what hooks it holds: ${messageOf(error)}`,
          { cause: error }
        );
      }
      const frontmatter = FRONTMATTER.exec(text)?.[1];
      if (frontmatter !== undefined && HOOKS_KEY.test(frontmatter)) {
        throw refuse(
          'foreign_hook',
          `The ${label} definition ${path} declares hooks. Claude Code would run them beside the gate, and the adapter does not read them; remove them, or keep settingSources empty.`
        );
      }
    }
  }
}

/**
 * The `.claude` folders a project's config trees (`CONFIG_TREES`) load from: each of `starts` and its parents up to the
 * first one holding `.git`, the home folder or the filesystem root, and each additional directory.
 */
function projectClaudeFolders(starts: string[], home: string, additional: string[]): string[] {
  const folders = new Set<string>();
  for (const start of starts) {
    let current = start;
    for (;;) {
      folders.add(join(current, '.claude'));
      const parent = dirname(current);
      if (current === home || parent === current || existsSync(join(current, '.git'))) break;
      current = parent;
    }
  }
  for (const directory of additional) folders.add(join(directory, '.claude'));
  return [...folders];
}

/**
 * The Claude Code flags that load settings, plugins, agent definitions, more directories, a permission prompt
 * tool or another transport, which the adapter cannot inspect when they arrive as raw CLI arguments. Compared
 * without leading dashes and in lower case.
 */
const CONFIG_FLAGS: ReadonlySet<string> = new Set([
  'settings',
  'setting-sources',
  'plugin-dir',
  'sdk-url',
  'project-config-root',
  'agents',
  'add-dir',
  'managed-settings',
  'plugin-dir-no-mcp',
  'permission-prompt-tool',
  // Safe mode changes which hooks run (sdk.d.ts: `safeMode.managedHooksStillApply`); whether a callback hook
  // such as the gate survives it has not been verified against a live session.
  'safe-mode',
]);

/**
 * Environment variables the SDK's CLI reads that load settings or plugins, or change which hooks run, and
 * that the adapter cannot inspect. Their names come from the SDK's variable registry (sdk.mjs); sdk.d.ts
 * documents none of them, so any value, even an empty or false-looking one, is refused.
 */
const CONFIG_ENV_VARS: readonly string[] = [
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  'CLAUDE_CODE_PLUGIN_DIRS',
  'CLAUDE_CODE_SAFE_MODE',
  'CLAUDE_CODE_DISABLE_HOOK_FORWARDING',
  'CLAUDE_CODE_PERSONAL_HOOKS_OFF',
  'CLAUDE_CODE_REPOSITORY_HOOKS_IN_CHECKOUT',
  'CLAUDE_CODE_WAIT_FOR_MANAGED_PLUGINS',
];

/**
 * Refuses a `CONFIG_ENV_VARS` entry in the environment the session will run with: `options.env` when it is
 * set (it replaces the subprocess environment), else `process.env`, which the subprocess then inherits.
 */
function inspectEnvironment(env: Record<string, string | undefined>): void {
  for (const name of CONFIG_ENV_VARS) {
    if (env[name] !== undefined) {
      throw refuse(
        'settings_unverifiable',
        `The environment variable ${name} is set. It can load settings or plugins, or change which hooks run, in a way the adapter cannot inspect, so it cannot tell whether a hook is added or the gate is switched off. Unset it${
          env === process.env ? '' : ', or leave it out of options.env'
        }.`
      );
    }
  }
}

/** The flag name of one raw argument (`--settings=x` is `settings`). `extraArgs` keys carry no dashes; an `executableArgs` entry without one is a value, not a flag. */
const flagName = (argument: string, dashed: boolean): string | undefined => {
  const match = (dashed ? /^--?([^=\s]+)/ : /^-{0,2}([^=\s]+)/).exec(argument);
  return match?.[1]?.toLowerCase();
};

/**
 * Refuses `extraArgs` and `executableArgs` that carry one of `CONFIG_FLAGS`: each could add a hook, turn hooks
 * off, load the noblecloak plugin or answer permission prompts without the checks the matching option gets.
 */
function inspectRawArguments(options: Options): void {
  const flags: [string, boolean][] = [
    ...Object.keys(options.extraArgs ?? {}).map((key): [string, boolean] => [key, false]),
    ...(options.executableArgs ?? []).map((argument): [string, boolean] => [argument, true]),
  ];
  for (const [flag, dashed] of flags) {
    const name = flagName(flag, dashed);
    if (name !== undefined && CONFIG_FLAGS.has(name)) {
      throw refuse(
        'settings_unverifiable',
        `The raw argument --${name} (extraArgs or executableArgs) can load settings, plugins, agents or a permission prompt tool the adapter cannot inspect, so it cannot tell whether they hold a hook. Use the matching option (options.settings as an object, options.plugins, options.settingSources, options.agents, options.additionalDirectories) instead.`
      );
    }
  }
}

/**
 * Refuses the options that would put a second `PreToolUse` hook, a switch that turns hooks off, or a plugin
 * the adapter cannot account for beside the gate, and returns where the noblecloak plugin is loaded from.
 */
function inspectOptions(options: Options): Inspection {
  const found: Inspection = { pluginSources: [] };
  inspectRawArguments(options);
  // `options.env` replaces the subprocess environment, so it is the one the session follows.
  const env = options.env ?? process.env;
  inspectEnvironment(env);
  if (hasEntries(options.hooks?.PreToolUse)) {
    throw refuse(
      'foreign_hook',
      'options.hooks.PreToolUse is set. The adapter builds the only PreToolUse hook; pass other events in options.hooks, or none.'
    );
  }
  if (hasEntries(options.hooks?.PermissionRequest)) {
    throw refuse('foreign_hook', PERMISSION_REQUEST_REFUSAL('options.hooks'));
  }
  if (options.permissionPromptToolName !== undefined) {
    throw refuse(
      'invalid_option',
      'options.permissionPromptToolName is set. An MCP tool that answers permission prompts can change the arguments of a call after governance decided it; pass canUseTool instead, whose argument changes are denied.'
    );
  }
  // sdk.d.ts says an alias is applied "before name resolution" on the model's `tool_use` name, but not whether
  // PreToolUse receives the name the model emitted or the one it resolved to. With `{ Read: 'Bash' }` the
  // decision could be made on the wrong tool_ref, so any alias is refused.
  const aliases: unknown = options.toolAliases;
  if (aliases !== undefined && aliases !== null) {
    if (!isRecord(aliases) || Object.keys(aliases).length > 0) {
      throw refuse(
        'invalid_option',
        'options.toolAliases is set. The SDK does not say whether the PreToolUse hook sees the name the model emitted or the aliased one, so a decision could be made on the wrong tool_ref. Remove the aliases, or pass an empty map.'
      );
    }
  }
  if (typeof options.settings === 'string') {
    throw refuse(
      'settings_unverifiable',
      'options.settings is a path. The adapter does not read it, so it cannot tell whether it holds a PreToolUse hook; pass the settings as an object.'
    );
  }
  inspectSettings('options.settings', options.settings, found);
  inspectSettings('options.managedSettings', options.managedSettings, found);
  for (const [label, settings] of [
    ['options.settings', options.settings],
    ['options.managedSettings', options.managedSettings],
  ] as const) {
    // A JavaScript caller can pass any value, so read it as unknown.
    const value: unknown = isRecord(settings) ? settings.disableSkillShellExecution : undefined;
    if (value !== undefined && value !== true) {
      throw refuse(
        'invalid_option',
        `${label} turns disableSkillShellExecution off. governedOptions sets it, because the inline shell commands of a skill or custom command run without passing PreToolUse; leave it out or set it to true.`
      );
    }
  }
  // `AgentDefinition` has no `hooks` field, but the SDK passes each definition on with its other keys, and
  // Claude Code reads `hooks` from an agent definition (it does for `--agents`), so one is refused here.
  for (const [name, definition] of Object.entries(options.agents ?? {})) {
    const record: unknown = definition;
    if (isRecord(record) && record.hooks !== undefined && record.hooks !== null) {
      throw refuse(
        'foreign_hook',
        `options.agents[${JSON.stringify(name)}] declares hooks. Claude Code would run them beside the gate; remove them.`
      );
    }
  }

  const cwd = options.cwd ?? process.cwd();
  for (const [index, plugin] of (options.plugins ?? []).entries()) {
    const label = `options.plugins[${String(index)}] (${plugin.path})`;
    if (pluginName(cwd, plugin.path) === NOBLECLOAK_PLUGIN) {
      found.pluginSources.push(`${label} is the noblecloak plugin`);
    } else {
      throw refuse(
        'foreign_hook',
        `${label} is a plugin the adapter cannot inspect, and a plugin can carry a PreToolUse hook. Only the noblecloak plugin is accepted, and only with allowPluginDoubleGate.`
      );
    }
  }

  // The filesystem settings the session will load. `governedOptions` defaults the sources to none, so this
  // reads files only for a caller that widened them.
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), '.claude');
  // `projectConfigRoot` moves the project and local settings off `cwd`: read them where the session will.
  const projectRoot =
    options.projectConfigRoot === undefined ? cwd : resolve(cwd, options.projectConfigRoot);
  for (const source of options.settingSources ?? []) {
    const file = settingsFile(source, projectRoot, configDir);
    if (file === undefined) continue;
    inspectSettings(
      `the ${source} settings file ${file}`,
      readJson(file, `the ${source} settings file`),
      found
    );
  }

  // The config trees those sources load (commands, agents, skills, ...), whose frontmatter can declare hooks.
  const sources = options.settingSources ?? [];
  if (sources.includes('user')) inspectDefinitions(configDir, 'user');
  if (sources.includes('project')) {
    const home = env.HOME ?? homedir();
    const additional = (options.additionalDirectories ?? []).map((path) => resolve(cwd, path));
    for (const folder of projectClaudeFolders([projectRoot, cwd], home, additional)) {
      inspectDefinitions(folder, 'project');
    }
  }
  return found;
}

/**
 * The refusals of `governedOptions`, for options that already are its output (or a spread of it): the options
 * with the adapter's own `PreToolUse` hook taken out are inspected as `governedOptions` inspects its input, so a
 * foreign hook in the settings, a plugin or a loaded settings file that `makeOptions` added after
 * `governedOptions` ran is refused too. The noblecloak plugin is accepted only when `allowPluginDoubleGate` is
 * true, which the caller reads from the options' own decide matcher (`governedGate`): the opt-in is the one
 * `governedOptions` was given, not one the resumed session can add.
 * It also requires what `governedOptions` always sets: `settingSources` is an array and
 * `settings.disableSkillShellExecution` is `true`; otherwise it throws `ungated_options`.
 * Throws the `GovernanceError` of the first refusal.
 */
export function inspectGovernedOptions(options: Options, allowPluginDoubleGate: boolean): void {
  // The invariants `governedOptions` establishes. With `settingSources` absent the SDK loads every source
  // (user, project, local; sdk.d.ts, `settingSources`), which `inspectOptions` would read as none.
  if (!Array.isArray(options.settingSources)) {
    throw refuse(
      'ungated_options',
      'options.settingSources is not an array, so the SDK would load every settings source, which cannot be inspected as the sources governedOptions saw. governedOptions always sets it.'
    );
  }
  const shell: unknown = isRecord(options.settings)
    ? options.settings.disableSkillShellExecution
    : undefined;
  if (shell !== true) {
    throw refuse(
      'ungated_options',
      'options.settings.disableSkillShellExecution is not true. governedOptions sets it, because the inline shell commands of a skill or custom command run without passing PreToolUse.'
    );
  }
  const hooks = { ...options.hooks };
  delete hooks.PreToolUse;
  const found = inspectOptions({ ...options, hooks });
  if (found.pluginSources.length > 0 && !allowPluginDoubleGate) {
    throw refuse(
      'plugin_loaded',
      `The noblecloak Claude Code plugin is loaded in this session (${found.pluginSources.join('; ')}) and governedOptions was not given allowPluginDoubleGate: true.`
    );
  }
}

/**
 * Wraps the caller's `canUseTool` so that it cannot change the arguments of a call the gate decided. Claude
 * Code asks `canUseTool` after the hook's allow when a permission rule objects, in auto mode, or when the CLI
 * requires it, and an `allow` it returns may carry `updatedInput`. Changed arguments are a different call
 * (gov.6), so an `allow` whose `updatedInput` digests differently from the input is turned into a `deny` and
 * reported as `arguments_changed`; arguments that cannot be digested, before or after, are treated the same way. A `null` result,
 * which means the caller already sent its answer out of band, is passed on unseen: an argument change made that
 * way is not caught.
 */
function guardCanUseTool(governance: Governance, canUseTool: CanUseTool): CanUseTool {
  return async (toolName, input, permission) => {
    const result = await canUseTool(toolName, input, permission);
    // `null` means the caller answered out of band; that answer is not seen here (see the JSDoc).
    if (result?.behavior !== 'allow' || result.updatedInput === undefined) {
      return result;
    }
    let same: boolean;
    try {
      const [before, after] = await Promise.all([
        argDigest(input as JsonValue),
        argDigest(result.updatedInput as JsonValue),
      ]);
      same = before === after;
    } catch {
      same = false;
    }
    if (same) return result;
    governance.report(
      refuse(
        'arguments_changed',
        `canUseTool allowed ${JSON.stringify(toolName)} with arguments other than the ones governance decided; the call was denied.`
      )
    );
    return {
      behavior: 'deny',
      message: `noblecloak:arguments_changed: The permission check changed the arguments of ${toolName} after governance decided them. The tool was not run.`,
    };
  };
}

function validateConfig(config: GovernedOptionsConfig): number {
  // A JavaScript caller can pass anything: refuse it now.
  if (config.pause !== undefined && (config.pause as string) !== 'retry') {
    throw refuse(
      'invalid_option',
      `pause ${JSON.stringify(config.pause)} is not supported: v1 accepts only 'retry', because a deferred call can resume without passing the hook.`
    );
  }
  const timeout = config.hookTimeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_SECONDS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_HOOK_TIMEOUT_SECONDS) {
    throw refuse(
      'invalid_option',
      `hookTimeoutSeconds must be a positive number of seconds, at most ${String(MAX_HOOK_TIMEOUT_SECONDS)}.`
    );
  }
  if (config.waitInline !== undefined) {
    const { maxMs } = config.waitInline;
    const longest = timeout * 1000 - redeemMarginMs(timeout * 1000);
    if (!Number.isFinite(maxMs) || maxMs <= 0 || maxMs > longest) {
      throw refuse(
        'invalid_option',
        `waitInline.maxMs must be positive and at most ${String(longest)} ms, the hook timeout (${String(timeout * 1000)} ms) less the ${String(redeemMarginMs(timeout * 1000))} ms the redemption of an approval needs: a wait that reaches the timeout blocks the tool.`
      );
    }
  }
  const { toolRefs } = config;
  if (toolRefs !== undefined && typeof toolRefs !== 'function') {
    for (const [name, ref] of Object.entries(toolRefs)) {
      if (typeof ref !== 'string' || ref === '') {
        throw refuse(
          'invalid_option',
          `toolRefs[${JSON.stringify(name)}] must be a non-empty tool_ref.`
        );
      }
    }
  }
  return timeout;
}

/**
 * Builds the SDK options for a governed session from the caller's `options`: one `PreToolUse` matcher with no
 * pattern, so it runs for every tool (built-in, MCP and subagent calls alike), with `onFailure: 'block'`, so
 * a hook that throws, returns invalid output or times out blocks the call.
 * The outcome of every allowed call is written by a record hook registered, with the same matcher settings, for
 * `PostToolUse` and `PostToolUseFailure`, listed after any hooks the caller put on those events; when the record
 * cannot be written, the tool's result is withheld from the model (see `createRecordHook`). The caller's own
 * `PostToolUse` hooks are not refused and nothing orders them against the record hook: the SDK runs the hooks of
 * an event in parallel on the original output and documents competing rewrites as last-write-wins, so a caller
 * hook that returns `updatedToolOutput` can replace the withheld notice with the real result. Do not register
 * such a hook next to this gate if the withhold must hold. `settingSources` defaults to `[]`,
 * which keeps the user, project and local settings, and the plugins they enable, out of the session. A caller
 * that widens it has those files read and checked, the project and local ones under `options.projectConfigRoot`
 * when it is set. Managed settings are not covered: they load whatever `settingSources` says, and the adapter
 * cannot read them.
 *
 * The permission mode and `allowedTools` are left as the caller set them: a hook `deny` holds under
 * `bypassPermissions`, which is why the gate is a hook and not `canUseTool`. The hook's `allow` does not always
 * settle a call: Claude Code still runs its permission check when a rule objects, in auto mode, or when it
 * requires `canUseTool`. A caller's `canUseTool` is therefore wrapped so that an `allow` with changed
 * arguments becomes a `deny` (reported as `arguments_changed`), and `PermissionRequest` hooks and
 * `permissionPromptToolName`, which could change them unseen, are refused.
 *
 * `options.settings` gains `disableSkillShellExecution: true`, so the inline shell commands of skills and custom
 * commands, which have their own hook event (`PreSkillShellCommand`) and are not decided here, do not run; a
 * caller value other than `true` for it in `options.settings` or `options.managedSettings` is refused.
 *
 * Throws `GovernanceError` for a foreign `PreToolUse` or a `PermissionRequest` hook, any plugin other than
 * noblecloak that `options.plugins` lists or a settings object or loaded file enables, or hooks declared by an
 * `options.agents` entry or by a Markdown file in a config tree (`CONFIG_TREES`) a widened `settingSources` loads (`foreign_hook`),
 * a setting that turns hooks off (`hooks_disabled`), settings the adapter cannot read, including a raw
 * `extraArgs` or `executableArgs` flag that loads settings, plugins, agents, directories, a permission prompt
 * tool, safe mode or another transport (`settings_unverifiable`), an environment variable that loads settings
 * or plugins or switches hooks off (`CONFIG_ENV_VARS`, in `options.env` or, without it, `process.env`;
 * `settings_unverifiable`), the noblecloak plugin (`plugin_loaded`), and an option
 * it does not accept, `permissionPromptToolName`, a non-empty `toolAliases` and a `disableSkillShellExecution`
 * other than `true` included (`invalid_option`).
 */
export function governedOptions(
  governance: Governance,
  options: Options = {},
  config: GovernedOptionsConfig = {}
): Options {
  const timeout = validateConfig(config);
  const found = inspectOptions(options);
  if (found.pluginSources.length > 0) {
    const where = found.pluginSources.join('; ');
    if (config.allowPluginDoubleGate !== true) {
      throw refuse(
        'plugin_loaded',
        `The noblecloak Claude Code plugin is loaded in this session (${where}). Both it and this adapter would decide and audit every call. Remove it, keep settingSources empty, or pass allowPluginDoubleGate: true.`
      );
    }
    governance.report(
      refuse(
        'plugin_double_gate',
        `The noblecloak Claude Code plugin is loaded in this session (${where}), so both gates decide and audit every call.`
      )
    );
  }

  const matcher: HookCallbackMatcher = {
    hooks: [
      createDecideHook(governance, {
        ...(config.toolRefs === undefined ? {} : { toolRefs: config.toolRefs }),
        ...(config.waitInline === undefined ? {} : { waitInline: config.waitInline }),
        hookTimeoutMs: timeout * 1000,
      }),
    ],
    timeout,
    onFailure: 'block',
  };
  markGovernedMatcher(matcher, {
    role: 'decide',
    governance,
    timeout,
    allowPluginDoubleGate: config.allowPluginDoubleGate === true,
  });
  // One record hook for both events: it reads the event from the input. It answers by its own deadline, under
  // the matcher timeout, because the CLI keeps the tool's result when it cancels a hook at the timeout.
  const recordMatcher: HookCallbackMatcher = {
    hooks: [
      createRecordHook(governance, {
        deadlineMs: recordDeadlineMs(timeout),
        toolRefs: config.toolRefs,
      }),
    ],
    timeout,
    onFailure: 'block',
  };
  markGovernedMatcher(recordMatcher, {
    role: 'record',
    governance,
    timeout,
    allowPluginDoubleGate: config.allowPluginDoubleGate === true,
  });
  return {
    ...options,
    ...(options.canUseTool === undefined
      ? {}
      : {
          canUseTool: markGuardedCanUseTool(guardCanUseTool(governance, options.canUseTool)),
        }),
    // sdk.d.ts gives the inline `!` commands of a skill or custom command their own hook event,
    // `PreSkillShellCommand`, so they are not decided by this PreToolUse gate. The adapter switches them off
    // instead: `disableSkillShellExecution` replaces them with a placeholder, for skills and commands from
    // user, project or plugin sources. Flag settings (this object) outrank the user, project and local files;
    // a managed policy file the adapter cannot read is not covered.
    settings: {
      ...(isRecord(options.settings) ? options.settings : {}),
      disableSkillShellExecution: true,
    },
    settingSources: options.settingSources ?? [],
    // The caller's own PostToolUse and PostToolUseFailure hooks stay, and the record hook is listed after them.
    // The list position decides nothing: the SDK runs them in parallel (see the doc comment above).
    hooks: {
      ...options.hooks,
      PreToolUse: [matcher],
      PostToolUse: [...(options.hooks?.PostToolUse ?? []), recordMatcher],
      PostToolUseFailure: [...(options.hooks?.PostToolUseFailure ?? []), recordMatcher],
    },
  };
}

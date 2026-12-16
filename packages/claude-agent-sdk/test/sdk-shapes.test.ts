/**
 * Pins the shapes of the installed `@anthropic-ai/claude-agent-sdk` that the adapter builds against. The
 * type-level checks fail `bun run typecheck` when a new SDK changes one of them; the runtime checks hold the
 * installed version to the one the manifest pins.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type {
  HookCallback,
  HookCallbackMatcher,
  HookInput,
  HookJSONOutput,
  HookPermissionDecision,
  Options,
  PostToolUseFailureHookInput,
  PostToolUseFailureHookSpecificOutput,
  PostToolUseHookInput,
  PostToolUseHookSpecificOutput,
  PreToolUseHookInput,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { createDecideHook, createGovernance } from '../src/index.js';

const manifest = (path: string): { version?: string; devDependencies?: Record<string, string> } =>
  JSON.parse(readFileSync(path, 'utf8')) as {
    version?: string;
    devDependencies?: Record<string, string>;
  };

describe('the installed Claude Agent SDK', () => {
  it('is the exact version the package manifest pins', () => {
    const own = manifest(join(import.meta.dirname, '..', 'package.json'));
    const installed = manifest(
      join(
        createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'),
        '..',
        'package.json'
      )
    );
    expect(own.devDependencies?.['@anthropic-ai/claude-agent-sdk']).toBe('0.3.346');
    expect(installed.version).toBe('0.3.346');
  });

  it('has the hook callback shape the decide hook is', () => {
    expectTypeOf<HookCallback>().parameters.toEqualTypeOf<
      [HookInput, string | undefined, { signal: AbortSignal }]
    >();
    expectTypeOf<HookCallback>().returns.toEqualTypeOf<Promise<HookJSONOutput>>();
    const hook = createDecideHook(
      createGovernance({ baseUrl: 'https://g.test', getToken: () => 't' })
    );
    expectTypeOf(hook).toEqualTypeOf<HookCallback>();
    expect(hook).toHaveLength(3);
  });

  it('has a hook matcher with an optional onFailure of continue or block, and a timeout in seconds', () => {
    expectTypeOf<HookCallbackMatcher['onFailure']>().toEqualTypeOf<
      'continue' | 'block' | undefined
    >();
    expectTypeOf<HookCallbackMatcher['timeout']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<HookCallbackMatcher['matcher']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<HookCallbackMatcher['hooks']>().toEqualTypeOf<HookCallback[]>();
  });

  it('has the Options members the adapter reads and sets', () => {
    expectTypeOf<Options['settingSources']>().toEqualTypeOf<SettingSource[] | undefined>();
    expectTypeOf<Options['hooks']>().toEqualTypeOf<
      Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined
    >();
    expectTypeOf<Options['plugins']>().not.toBeAny();
    expectTypeOf<Options['settings']>().not.toBeAny();
    expectTypeOf<Options['managedSettings']>().not.toBeAny();
    expectTypeOf<Options['cwd']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Options['env']>().toEqualTypeOf<Record<string, string | undefined> | undefined>();
  });

  it('puts the tool call and the subagent marker on the PreToolUse input', () => {
    expectTypeOf<PreToolUseHookInput['tool_name']>().toEqualTypeOf<string>();
    expectTypeOf<PreToolUseHookInput['tool_input']>().toEqualTypeOf<unknown>();
    expectTypeOf<PreToolUseHookInput['tool_use_id']>().toEqualTypeOf<string>();
    expectTypeOf<PreToolUseHookInput['agent_id']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PreToolUseHookInput['hook_event_name']>().toEqualTypeOf<'PreToolUse'>();
  });

  it('puts the call, its result and its id on the PostToolUse input the record hook reads', () => {
    expectTypeOf<PostToolUseHookInput['hook_event_name']>().toEqualTypeOf<'PostToolUse'>();
    expectTypeOf<PostToolUseHookInput['tool_name']>().toEqualTypeOf<string>();
    expectTypeOf<PostToolUseHookInput['tool_input']>().toEqualTypeOf<unknown>();
    expectTypeOf<PostToolUseHookInput['tool_response']>().toEqualTypeOf<unknown>();
    expectTypeOf<PostToolUseHookInput['tool_use_id']>().toEqualTypeOf<string>();
    expectTypeOf<PostToolUseHookInput['agent_id']>().toEqualTypeOf<string | undefined>();
  });

  it('puts the error and the interrupt flag on the PostToolUseFailure input, and no result', () => {
    expectTypeOf<
      PostToolUseFailureHookInput['hook_event_name']
    >().toEqualTypeOf<'PostToolUseFailure'>();
    expectTypeOf<PostToolUseFailureHookInput['tool_name']>().toEqualTypeOf<string>();
    expectTypeOf<PostToolUseFailureHookInput['tool_use_id']>().toEqualTypeOf<string>();
    expectTypeOf<PostToolUseFailureHookInput['error']>().toEqualTypeOf<string>();
    expectTypeOf<PostToolUseFailureHookInput['is_interrupt']>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<PostToolUseFailureHookInput>().not.toHaveProperty('tool_response');
  });

  it('lets PostToolUse replace the output (updatedToolOutput), and PostToolUseFailure only add context', () => {
    expectTypeOf<PostToolUseHookSpecificOutput['hookEventName']>().toEqualTypeOf<'PostToolUse'>();
    expectTypeOf<PostToolUseHookSpecificOutput['updatedToolOutput']>().toEqualTypeOf<unknown>();
    expectTypeOf<PostToolUseHookSpecificOutput['additionalContext']>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf<
      PostToolUseFailureHookSpecificOutput['hookEventName']
    >().toEqualTypeOf<'PostToolUseFailure'>();
    expectTypeOf<PostToolUseFailureHookSpecificOutput['additionalContext']>().toEqualTypeOf<
      string | undefined
    >();
    expectTypeOf<PostToolUseFailureHookSpecificOutput>().not.toHaveProperty('updatedToolOutput');
    expectTypeOf<PostToolUseHookSpecificOutput>().toExtend<
      NonNullable<Extract<HookJSONOutput, { hookSpecificOutput?: unknown }>['hookSpecificOutput']>
    >();
  });

  it('has PostToolUse and PostToolUseFailure among the hook events, with the matcher shape the gate uses', () => {
    expectTypeOf<'PostToolUse'>().toExtend<HookEvent>();
    expectTypeOf<'PostToolUseFailure'>().toExtend<HookEvent>();
    expectTypeOf<NonNullable<Options['hooks']>['PostToolUse']>().toEqualTypeOf<
      HookCallbackMatcher[] | undefined
    >();
    expectTypeOf<NonNullable<Options['hooks']>['PostToolUseFailure']>().toEqualTypeOf<
      HookCallbackMatcher[] | undefined
    >();
  });

  it('offers defer in the permission decision, which the adapter never emits', () => {
    expectTypeOf<'defer'>().toExtend<HookPermissionDecision>();
    expectTypeOf<HookPermissionDecision>().toEqualTypeOf<'allow' | 'deny' | 'ask' | 'defer'>();
  });
});

type HookEvent = keyof NonNullable<Options['hooks']>;

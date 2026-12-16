/**
 * The agent process: runs one prompt in a governed session. A call that needs approval is denied with the
 * approval's handle; the model is told, and the session ends. The session lives in Claude Code's transcript.
 */
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { approvalIdOf, denialCodeOf } from '@noblecloak/claude-agent-sdk';

import { say } from '../log.js';
import { createOutcome } from '../outcome.js';
import { buildOptions, configFromEnv, governanceFromEnv, PROMPT } from '../session.js';

interface Block {
  readonly type?: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly tool_use_id?: string;
  readonly is_error?: boolean;
  readonly content?: unknown;
}

/** The content blocks of an assistant or user message. */
function blocksOf(message: SDKMessage): Block[] {
  if (message.type !== 'assistant' && message.type !== 'user') return [];
  const content: unknown = message.message.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

/** The text of a tool result, which is a string or a list of text blocks. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as { text?: unknown }[])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/** Reads the denial of the adapter back out of the text the model was given (the hook's own reason). */
function denialIn(text: string): { code?: string; approval_id?: string } {
  const at = text.indexOf('noblecloak:');
  if (at === -1) return {};
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse' as const,
      permissionDecision: 'deny' as const,
      permissionDecisionReason: text.slice(at),
    },
  };
  const code = denialCodeOf(output);
  const approvalId = approvalIdOf(output);
  return {
    ...(code === undefined ? {} : { code }),
    ...(approvalId === undefined ? {} : { approval_id: approvalId }),
  };
}

const options = buildOptions(governanceFromEnv(), configFromEnv());
const calls = new Map<string, { name: string; input: unknown }>();
const outcome = createOutcome();
for await (const message of query({ prompt: PROMPT, options })) {
  if (message.type === 'system' && message.subtype === 'init') {
    say('session', { session_id: message.session_id });
  }
  for (const block of blocksOf(message)) {
    if (block.type === 'tool_use' && block.id !== undefined && block.name !== undefined) {
      calls.set(block.id, { name: block.name, input: block.input });
    }
    if (block.type === 'tool_result' && block.is_error === true) {
      const call = calls.get(block.tool_use_id ?? '');
      say('tool_denied', {
        tool_use_id: block.tool_use_id,
        tool: call?.name,
        input: call?.input,
        ...denialIn(textOf(block.content)),
      });
    }
  }
  if (message.type === 'result') {
    outcome.result(message.is_error);
    say('agent_finished', { session_id: message.session_id, subtype: message.subtype });
  }
}
// A stream that ends without a `result` message (the CLI crashed or exited early) is a failed run.
if (!outcome.finished) say('agent_no_result');
process.exit(outcome.exitCode());

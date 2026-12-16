/**
 * The approval handle a denial carries: the approval id, written into the reason as `[approval_id=<id>]` so the
 * caller and the resume worker can read it back.
 */
import type { HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

import { CODE_PREFIX } from './denial.js';

/** An approval id can ride in a denial reason only when it holds no whitespace and no `]`. */
const CARRIABLE_ID = /^[^\s\]]+$/;
const HANDLE_PATTERN = /\[approval_id=([^\s\]]+)\]/;

/** Whether `id` can be carried in a denial reason and read back by `approvalIdOf`. */
export const isCarriableApprovalId = (id: unknown): id is string =>
  typeof id === 'string' && CARRIABLE_ID.test(id);

/** The text that carries an approval id in a denial reason: `[approval_id=<id>]`. */
export const approvalHandle = (id: string): string => `[approval_id=${id}]`;

/**
 * The approval id a denial made by this hook carries, or undefined for any other output (an allow, a denial
 * that carries no approval, or a denial another hook made). The caller and the resume worker find the approval
 * to wait on, withdraw or resume through it.
 */
export function approvalIdOf(output: HookJSONOutput): string | undefined {
  const specific = 'hookSpecificOutput' in output ? output.hookSpecificOutput : undefined;
  if (specific?.hookEventName !== 'PreToolUse' || specific.permissionDecision !== 'deny') {
    return undefined;
  }
  const reason = specific.permissionDecisionReason;
  if (!reason?.startsWith(CODE_PREFIX)) return undefined;
  return HANDLE_PATTERN.exec(reason)?.[1];
}

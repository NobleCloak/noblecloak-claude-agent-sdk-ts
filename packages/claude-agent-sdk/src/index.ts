/**
 * The package's public entry: the adapter's governance object, the options builder that puts every tool call
 * behind the decide hook and records its outcome, the pause (a call that needs approval is denied with the
 * approval id; `withdrawApproval`; the opt-in inline wait), the redemption of an approved call the model retries,
 * the worker that resumes the session of an approved approval (`resumeApproval`, `waitAndResume`, `runResumer`),
 * and the denial and error types.
 */
export const PACKAGE_NAME = '@noblecloak/claude-agent-sdk';

export { createGovernance } from './governance.js';
export type {
  DecidedCall,
  Governance,
  GovernanceOptions,
  RecordRetry,
  WhenUnroutable,
} from './governance.js';
export { DEFAULT_HOOK_TIMEOUT_SECONDS, governedOptions } from './options.js';
export type { GovernedOptionsConfig } from './options.js';
export { createDecideHook, denialCodeOf } from './hook.js';
export type { DenialCode } from './hook.js';
export { withdrawApproval } from './approval.js';
export type { WithdrawOutcome } from './approval.js';
export { approvalIdOf } from './handle.js';
export { defaultRetryPrompt, resumeApproval } from './resume.js';
export type {
  QueryFunction,
  ResumeOptions,
  ResumeOutcome,
  SkipReason,
  UnresumableReason,
} from './resume.js';
export { runResumer, waitAndResume } from './worker.js';
export type { ResumerHandle, ResumerOptions, WaitOptions } from './worker.js';
export { createRecordHook } from './record.js';
export { GovernanceError } from './errors.js';
export type { GovernanceErrorCode } from './errors.js';
export { defaultToolRef } from './tool-refs.js';
export type { ToolRefs } from './tool-refs.js';

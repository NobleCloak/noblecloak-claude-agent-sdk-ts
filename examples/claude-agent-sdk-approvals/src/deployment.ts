/** What the demo does to the deployment itself: registers the tools, plays the approver, and reads state back. */

export interface Deployment {
  readonly baseUrl: string;
}

async function call(
  deployment: Deployment,
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<Response> {
  return fetch(`${deployment.baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The per-tool setting that shows the call's arguments to approvers (contract rev 5). Named once. */
export const SHOW_ARGUMENTS_FIELD = 'show_arguments_to_approvers';

/** The tools of the example: external tools whose policy is "ask", so every call waits for an approver. */
export const EXAMPLE_TOOLS = [
  { tool_ref: 'ext:billing:issue_refund', description: 'Refund an order.' },
  { tool_ref: 'ext:claude-code:bash', description: 'Run a shell command.' },
] as const;

/**
 * Puts the tools in the catalog, registered with the setting that shows the call's arguments to approvers on
 * the single read, so the approver sees what they approve.
 */
export async function registerTools(deployment: Deployment, token: string): Promise<void> {
  for (const tool of EXAMPLE_TOOLS) {
    const response = await call(deployment, token, 'POST', '/v1/tools', {
      ...tool,
      transport: 'external',
      side_effect_level: 'external',
      input_schema: { type: 'object' },
      owner_kind: 'org',
      [SHOW_ARGUMENTS_FIELD]: true,
    });
    // Every `Stack` starts a new mock and registers once, so any refusal is a refusal of the body.
    if (!response.ok) {
      throw new Error(
        `registering ${tool.tool_ref} answered ${String(response.status)}: ${await response.text()}`
      );
    }
  }
}

export interface ApprovalRow {
  readonly id: string;
  readonly state: string;
  readonly action_digest: string;
  readonly tool_ref: string;
}

/** The approvals in `state` that the token can read, oldest first. */
export async function listApprovals(
  deployment: Deployment,
  token: string,
  state: string
): Promise<ApprovalRow[]> {
  const listed = await call(deployment, token, 'GET', `/v1/approvals?state=${state}`);
  if (!listed.ok) throw new Error(`listing approvals answered ${String(listed.status)}`);
  const rows = ((await listed.json()) as { data: ApprovalRow[] }).data;
  // The listing is newest first.
  return [...rows].reverse();
}

/** The records the deployment holds (written by the adapter's record hook), as the service principal reads them. */
export async function listRecords(
  deployment: Deployment,
  token: string
): Promise<Record<string, unknown>[]> {
  const listed = await call(deployment, token, 'GET', '/v1/records');
  if (!listed.ok) throw new Error(`listing records answered ${String(listed.status)}`);
  return ((await listed.json()) as { data: Record<string, unknown>[] }).data;
}

async function pendingFor(deployment: Deployment, approverToken: string): Promise<ApprovalRow[]> {
  const listed = await call(
    deployment,
    approverToken,
    'GET',
    '/v1/approvals?state=pending&approver=me'
  );
  if (!listed.ok) throw new Error(`listing approvals answered ${String(listed.status)}`);
  return [...((await listed.json()) as { data: ApprovalRow[] }).data].reverse();
}

/**
 * The approver: a person in the inbox, here a script. Approves the pending approvals it can see (only those in
 * `only` when given) and returns their ids. The approver is a user principal; the agent's service principal can
 * never approve.
 */
export async function approvePending(
  deployment: Deployment,
  approverToken: string,
  only?: readonly string[]
): Promise<string[]> {
  const approved: string[] = [];
  for (const approval of await pendingFor(deployment, approverToken)) {
    if (only !== undefined && !only.includes(approval.id)) continue;
    const answer = await call(
      deployment,
      approverToken,
      'POST',
      `/v1/approvals/${approval.id}/approve`,
      { expected_action_digest: approval.action_digest }
    );
    if (!answer.ok) throw new Error(`approving ${approval.id} answered ${String(answer.status)}`);
    approved.push(approval.id);
  }
  return approved;
}

/** The approver says no to the pending approvals it can see (only those in `only` when given); returns their ids. */
export async function denyPending(
  deployment: Deployment,
  approverToken: string,
  only?: readonly string[],
  reason = 'Not approved.'
): Promise<string[]> {
  const denied: string[] = [];
  for (const approval of await pendingFor(deployment, approverToken)) {
    if (only !== undefined && !only.includes(approval.id)) continue;
    const answer = await call(
      deployment,
      approverToken,
      'POST',
      `/v1/approvals/${approval.id}/resolve`,
      { resolution: 'rejected', expected_action_digest: approval.action_digest, reason }
    );
    if (!answer.ok) throw new Error(`denying ${approval.id} answered ${String(answer.status)}`);
    denied.push(approval.id);
  }
  return denied;
}

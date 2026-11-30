/**
 * Approval notification through the Resend path this deployment already uses
 * for lead confirmations.
 *
 * Delivery is best-effort by design: the approval row is already stored and a
 * mail failure is recorded on it, never rethrown at the caller. A deployment
 * without `RESEND_API_KEY` records `skipped`, which is the honest answer to
 * "was anyone told?".
 */

import type { ResendConfig } from "../config.ts";
import type { ApprovalRow, NotifyStatus } from "../types.ts";
import { secondsRemaining } from "./service.ts";

const RESEND_TIMEOUT_MS = 8_000;

export interface NotifyOutcome {
  status: NotifyStatus;
  reason: string | null;
}

export async function sendApprovalEmail(input: {
  resend: ResendConfig;
  approval: ApprovalRow;
  recipients: string[];
  now: Date;
}): Promise<NotifyOutcome> {
  if (input.recipients.length === 0) return { status: "skipped", reason: "no_recipients" };
  if (!input.resend.apiKey) return { status: "skipped", reason: "resend_not_configured" };

  const remaining = secondsRemaining(input.approval, input.now);
  const body =
    `An action needs a decision.\n\n` +
    `Tool:    ${input.approval.tool}\n` +
    `Action:  ${input.approval.action}\n` +
    `Target:  ${input.approval.target}\n` +
    `Digest:  ${input.approval.hostDigest}\n` +
    `Expires: ${input.approval.expiresAt} (${remaining}s)\n` +
    `Approval: ${input.approval.id}\n\n` +
    `Decide it in the Dirgha console, or POST /api/v1/approvals/${input.approval.id}/decide ` +
    `with {"decision":"approve"|"refuse"}. If nobody decides in time the request is refused, ` +
    `and the record says whether anyone was ever asked.\n\n— Dirgha\nhello@dirgha.ai\n`;

  let response: Response;
  try {
    response = await fetch(`${input.resend.apiBase}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.resend.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: input.resend.from,
        to: input.recipients,
        subject: `Approval needed: ${input.approval.action} on ${input.approval.target}`,
        text: body,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    return { status: "failed", reason };
  }
  if (!response.ok) {
    // The provider's body can echo the recipient; keep only the status.
    return { status: "failed", reason: `http_${response.status}` };
  }
  return { status: "sent", reason: null };
}

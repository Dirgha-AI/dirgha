/**
 * Mail approval-request wiring.
 *
 * `requestMailApproval` closes the gap between a `MailIntent` and the record
 * `createMailAdapter` consumes: it builds the canonical `mail_send` approval
 * request with the adapter's own `mailApprovalInput`/`mailApprovalPolicy` (so
 * the recipient binding and input digest always agree), persists it through
 * any `ApprovalQueueAdapter`/`LocalApprovalStore`, and returns the approval id.
 *
 * The caller then approves and passes `approvalId` to
 * `adapter.run(intent, { approvalId })`. Nothing here delivers mail or holds a
 * credential.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalQuorumConfig } from "../approvals/model.js";
import {
  AdapterApprovalRequestError,
  bindAdapterApprovalRequest,
  type ApprovalRequestWriter,
  type BoundAdapterApprovalRequest,
} from "../approvals/request-binding.js";
import {
  computeMailIntentDigest,
  mailApprovalInput,
  mailApprovalPolicy,
  validateMailIntent,
} from "./mail-adapter.js";
import type { MailApprovalPolicy, MailIntent } from "./types.js";

/** Policy overrides for the created `mail_send` record. */
export interface MailApprovalPolicyOverrides {
  ttlSeconds?: number;
  requireStepUp?: boolean;
  riskLevel?: MailApprovalPolicy["riskLevel"];
}

export interface RequestMailApprovalDeps {
  /** Local store or any `ApprovalQueueAdapter` (`request` is all that is used). */
  approvals: ApprovalRequestWriter;
  policy?: MailApprovalPolicyOverrides;
  /** m-of-n quorum pass-through; absent/null keeps the single-approver path. */
  quorum?: ApprovalQuorumConfig | null;
  now?: Date;
}

/** A persisted mail approval, bound to the exact recipient and message. */
export type MailApprovalRequest = BoundAdapterApprovalRequest;

/**
 * Create and persist the canonical `mail_send` approval for a mail intent.
 *
 * @throws {AdapterApprovalRequestError} `invalid_intent` when the intent is
 *   malformed, `invalid_quorum` when the quorum config is invalid, and
 *   `request_rejected` when the store refuses the write. Fail closed: no
 *   approval id is returned on any refusal.
 */
export async function requestMailApproval(
  intent: MailIntent,
  deps: RequestMailApprovalDeps,
): Promise<MailApprovalRequest> {
  const invalid = validateMailIntent(intent);
  if (invalid !== null) {
    throw new AdapterApprovalRequestError("invalid_intent", `invalid mail intent: ${invalid}`);
  }

  const policy = mailApprovalPolicy(deps.policy ?? {});
  const input = mailApprovalInput(intent, policy);

  return bindAdapterApprovalRequest(input, computeMailIntentDigest(intent), {
    approvals: deps.approvals,
    ...(deps.quorum !== undefined ? { quorum: deps.quorum } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
}

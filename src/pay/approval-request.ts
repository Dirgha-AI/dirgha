/**
 * Pay approval-request wiring.
 *
 * `requestPayApproval` closes the gap between a `SpendIntent` and the record
 * `createSpendAdapter` consumes: it builds the canonical `spend` approval
 * request with the adapter's own `spendApprovalInput`/`spendPolicyForAmount`
 * (so the digest and policy always agree), persists it through any
 * `ApprovalQueueAdapter`/`LocalApprovalStore`, and returns the approval id.
 *
 * The caller then approves (step-up is enforced by the store for `spend`) and
 * passes `approvalId` to `adapter.run(intent, { approvalId })`. Nothing here
 * settles funds or touches the rail.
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
  computeSpendIntentDigest,
  spendApprovalInput,
  spendPolicyForAmount,
  validateSpendIntent,
} from "./spend-adapter.js";
import type { SpendIntent } from "./types.js";

/** Policy overrides for the created `spend` record (amount still escalates). */
export interface PayApprovalPolicyOverrides {
  escalationThreshold?: number;
  ttlSeconds?: number;
  requireStepUp?: boolean;
}

export interface RequestPayApprovalDeps {
  /** Local store or any `ApprovalQueueAdapter` (`request` is all that is used). */
  approvals: ApprovalRequestWriter;
  policy?: PayApprovalPolicyOverrides;
  /** m-of-n quorum pass-through; absent/null keeps the single-approver path. */
  quorum?: ApprovalQuorumConfig | null;
  now?: Date;
}

/** A persisted spend approval, bound to the exact intent the adapter verifies. */
export type PayApprovalRequest = BoundAdapterApprovalRequest;

/**
 * Create and persist the canonical `spend` approval for a spend intent.
 *
 * @throws {AdapterApprovalRequestError} `invalid_intent` when the intent is
 *   malformed, `invalid_quorum` when the quorum config is invalid, and
 *   `request_rejected` when the store refuses the write. Fail closed: no
 *   approval id is returned on any refusal.
 */
export async function requestPayApproval(
  intent: SpendIntent,
  deps: RequestPayApprovalDeps,
): Promise<PayApprovalRequest> {
  const invalid = validateSpendIntent(intent);
  if (invalid !== null) {
    throw new AdapterApprovalRequestError("invalid_intent", `invalid spend intent: ${invalid}`);
  }

  const policy = spendPolicyForAmount(intent, deps.policy ?? {});
  const input = spendApprovalInput(intent, policy);

  return bindAdapterApprovalRequest(input, computeSpendIntentDigest(intent), {
    approvals: deps.approvals,
    ...(deps.quorum !== undefined ? { quorum: deps.quorum } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
}

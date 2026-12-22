/**
 * Approval request binding for module adapters (Pay, Mail).
 *
 * Both adapters that consume an approved record (`createSpendAdapter` in
 * `src/pay`, `createMailAdapter` in `src/mail`) verify the same record shape:
 * a canonical `kind`, a `tool`/`action`/`target` triple, the exact
 * `action.inputDigest`, an `expiresAt` window and `status: "approved"`.
 * Those adapters do not create records; this module is the small shared helper
 * that turns an adapter's `RequestApprovalInput` into a persisted, canonical
 * approval request and returns the id that the adapter can then verify.
 *
 * The digest is never recomputed here. `bindAdapterApprovalRequest` persists the
 * exact input the adapter built (the store derives `action.inputDigest` from
 * `action.input` with the same canonical JSON function), so the created record
 * is guaranteed to satisfy the adapter's binding check by construction.
 *
 * Fail closed: a malformed quorum config or a store refusal throws a typed
 * `AdapterApprovalRequestError`; no partially built request is returned.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  validateQuorumConfig,
  type ApprovalQuorumConfig,
  type ApprovalRecord,
  type RequestApprovalInput,
} from "./model.js";

export const ADAPTER_APPROVAL_REQUEST_SCHEMA = "dirgha.adapter-approval-request/v1" as const;

/** The only store capability this helper needs (a local store or HTTP adapter). */
export interface ApprovalRequestWriter {
  request(input: RequestApprovalInput): Promise<ApprovalRecord>;
}

export type AdapterApprovalRequestCode =
  /** The Pay/Mail intent itself is malformed; no approval was requested. */
  | "invalid_intent"
  /** The m-of-n configuration failed `validateQuorumConfig`. */
  | "invalid_quorum"
  /** The approval store threw or refused the request. */
  | "request_rejected";

/** Typed refusal for adapter approval-request creation. */
export class AdapterApprovalRequestError extends Error {
  readonly code: AdapterApprovalRequestCode;

  constructor(code: AdapterApprovalRequestCode, message: string) {
    super(message);
    this.name = "AdapterApprovalRequestError";
    this.code = code;
  }
}

export interface BindApprovalRequestOptions {
  approvals: ApprovalRequestWriter;
  /** m-of-n quorum pass-through; absent/null keeps the single-approver path. */
  quorum?: ApprovalQuorumConfig | null;
  /** Creation timestamp override (tests / replay). */
  now?: Date;
}

/**
 * A persisted adapter approval request: everything a caller needs to wait for,
 * approve and then hand the id to the adapter.
 */
export interface BoundAdapterApprovalRequest {
  schema: typeof ADAPTER_APPROVAL_REQUEST_SCHEMA;
  /** Canonical approval id; pass to `adapter.run(intent, { approvalId })`. */
  approvalId: string;
  /** The persisted record as the store returned it (status `pending`). */
  record: ApprovalRecord;
  /** Digest of the adapter intent (pay spend identity / mail message identity). */
  intentDigest: string;
  /** The exact `action.inputDigest` the adapter will verify. */
  actionDigest: string;
  /** Wall-clock expiry of the approved window (`record.expiresAt`). */
  expiresAt: string;
}

/**
 * Validate the quorum config, persist the adapter's exact approval request and
 * return the bound ids. Throws `AdapterApprovalRequestError` on any refusal.
 */
export async function bindAdapterApprovalRequest(
  input: RequestApprovalInput,
  intentDigest: string,
  opts: BindApprovalRequestOptions,
): Promise<BoundAdapterApprovalRequest> {
  const invalidQuorum = validateQuorumConfig(opts.quorum);
  if (invalidQuorum !== null) {
    throw new AdapterApprovalRequestError("invalid_quorum", invalidQuorum);
  }

  const payload: RequestApprovalInput = {
    ...input,
    ...(opts.quorum !== undefined ? { quorum: opts.quorum } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };

  let record: ApprovalRecord;
  try {
    record = await opts.approvals.request(payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AdapterApprovalRequestError(
      "request_rejected",
      `approval store refused the ${input.kind} request: ${message}`,
    );
  }

  return {
    schema: ADAPTER_APPROVAL_REQUEST_SCHEMA,
    approvalId: record.id,
    record,
    intentDigest,
    actionDigest: record.action.inputDigest,
    expiresAt: record.expiresAt,
  };
}

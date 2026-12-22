/**
 * Mail (Machine Mail) send boundary — shared types.
 *
 * This module is the in-repo adapter between Dirgha's security plane and an
 * external mail module. It does not deliver anything on its own: it validates a
 * mail intent, evaluates it through Guard, requires a `mail_send` approval from
 * the canonical approval queue, and records canonical receipts. Delivery is
 * delegated to an injected `MailClient`; the external Machine Mail module stays
 * external and no credential, SMTP/HTTP client or message body lives in this
 * tree.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalRequester, ApprovalRiskLevel } from "../approvals/model.js";

export const MAIL_INTENT_SCHEMA = "dirgha.mail-intent/v1" as const;
/** Deterministic receipt payload for a gated mail send. */
export const MAIL_RECEIPT_PAYLOAD_SCHEMA = "dirgha.mail.send-receipt-payload/v1" as const;
/** Receipt `kind` for the pre-delivery decision receipt. */
export const MAIL_DECISION_RECEIPT_KIND = "mail.send.decision" as const;
/** Receipt `kind` for the delivery/refusal outcome receipt. */
export const MAIL_OUTCOME_RECEIPT_KIND = "mail.send.outcome" as const;

/**
 * A mail intent: the product's request to send one message through the mail
 * module. The message body and attachment bytes never travel in the intent or
 * a receipt — only their `sha256:<hex>` content digests, so the receipt binds
 * exactly what was approved without publishing it.
 */
export interface MailIntent {
  workspaceId: string;
  requester: ApprovalRequester;
  recipient: string;
  subject: string;
  /** `sha256:<hex>` digest of the message body (see `computeMailBodyDigest`). */
  bodyDigest: string;
  /** Content digests of the attachments, in message order. */
  attachments: readonly string[];
  /** Human-readable reason shown to the approver. */
  purpose: string;
}

/** What the injected mail client receives. Contains no credential or body. */
export interface MailSendRequest {
  workspaceId: string;
  recipient: string;
  subject: string;
  bodyDigest: string;
  attachments: readonly string[];
  purpose: string;
  /** Digest of the approved mail intent; clients may key idempotency on it. */
  intentDigest: string;
  /** Canonical approval id that authorised this send. */
  approvalId: string;
}

export interface MailResult {
  ok: boolean;
  /** Client-side message reference; null when the client refused or never ran. */
  messageId: string | null;
  /** Client-specific failure code (free text, never a secret). */
  code: string;
  message: string;
  /** True when the client only simulates delivery. */
  simulated: boolean;
}

/**
 * The external boundary. Implementations live outside this repo (or in a
 * deployment-specific adapter); the fake below is for tests only.
 */
export interface MailClient {
  readonly id: string;
  /** True only for a client that delivers real mail. Fakes must report false. */
  readonly live: boolean;
  send(request: MailSendRequest): Promise<MailResult>;
}

export type MailStage =
  | "validate"
  | "gate"
  | "approval"
  | "receipt"
  | "client"
  | "send";

export type MailRefusalCode =
  /** The intent itself is malformed (recipient, subject, digests, purpose). */
  | "invalid_intent"
  /** Guard denied the mail action. */
  | "gate_denied"
  /** Guard threw or could not be evaluated; deny wins. */
  | "gate_unavailable"
  /** No approval id was supplied. */
  | "approval_required"
  /** The approval id is unknown to the queue. */
  | "approval_not_found"
  /** The approval is pending, denied or cancelled. */
  | "approval_not_approved"
  /** The approval window has closed. */
  | "approval_expired"
  /** The approval is for a different action, recipient or message. */
  | "approval_mismatch"
  /** The decision receipt could not be signed or persisted. */
  | "receipt_unavailable"
  /** The mail client threw instead of answering. */
  | "mail_unavailable"
  /** The mail client answered with a refusal. */
  | "mail_refused"
  /** Delivery happened but the outcome receipt could not be persisted. */
  | "outcome_receipt_unavailable";

export interface MailOutcome {
  ok: boolean;
  stage: MailStage;
  code: MailRefusalCode | null;
  message: string;
  /** True only when the client reported a non-simulated successful send. */
  delivered: boolean;
  /** True when the outcome (send or refuse) is covered by a persisted receipt. */
  receipted: boolean;
  decision?: import("../safety/guard/types.js").GuardDecision;
  approval?: import("../approvals/model.js").ApprovalRecord | null;
  delivery?: MailResult;
  receipt?: import("../receipts/schema.js").CanonicalReceipt | null;
  outcomeReceipt?: import("../receipts/schema.js").CanonicalReceipt | null;
}

/** Policy shape for a mail send approval record. */
export interface MailApprovalPolicy {
  riskLevel: ApprovalRiskLevel;
  stepUp: boolean;
  ttlSeconds: number;
}

/** Everything bound into a mail receipt payload (all deterministic). */
export interface MailReceiptPayloadSource {
  intent: MailIntent;
  decision: import("../safety/guard/types.js").GuardDecision;
  approval: import("../approvals/model.js").ApprovalRecord | null;
  module: string;
  /** "sent" | "refused" | "mail_unavailable"; omitted on the decision receipt. */
  outcome?: string;
}

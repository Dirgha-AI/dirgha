/**
 * Pay (Abundance) spend boundary — shared types.
 *
 * This module is the in-repo adapter between Dirgha's security plane and an
 * external payment rail. It does not settle anything on its own: it validates
 * a spend intent, evaluates it through Guard, requires a `spend` approval from
 * the canonical approval queue, and records canonical receipts. Settlement is
 * delegated to an injected `PayRailClient`; the external Abundance module stays
 * external and no key, wallet or network client lives in this tree.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ApprovalRequester, ApprovalRiskLevel } from "../approvals/model.js";
import type { SpendCurrency } from "../spend/types.js";

export const SPEND_INTENT_SCHEMA = "dirgha.spend-intent/v1" as const;
/** Deterministic receipt payload for a gated spend decision. */
export const SPEND_RECEIPT_PAYLOAD_SCHEMA = "dirgha.pay.spend-receipt-payload/v1" as const;
/** Receipt `kind` for the pre-settlement decision receipt. */
export const SPEND_DECISION_RECEIPT_KIND = "pay.spend.decision" as const;
/** Receipt `kind` for the settlement/refusal outcome receipt. */
export const SPEND_OUTCOME_RECEIPT_KIND = "pay.spend.outcome" as const;

/**
 * A spend intent: the product's request to move money through the rail.
 * `amount` is a positive safe integer in minor units of `currency`
 * (`usd_cents`, `micro_usdc`, `sats`) — never a float.
 */
export interface SpendIntent {
  workspaceId: string;
  requester: ApprovalRequester;
  amount: number;
  currency: SpendCurrency;
  /** Payee identity as the rail knows it (handle, address, account ref). */
  counterparty: string;
  /** Human-readable reason shown to the approver. */
  reason: string;
  /** Opaque wallet reference owned by the external rail. */
  walletRef: string;
  /** Optional non-secret memo bound into the receipt. */
  memo?: string;
}

/** What the injected rail receives. Contains no key material. */
export interface PayRailAuthorizationRequest {
  workspaceId: string;
  amount: number;
  currency: SpendCurrency;
  counterparty: string;
  walletRef: string;
  reason: string;
  memo: string | null;
  /** Digest of the approved spend payload; rails may key idempotency on it. */
  intentDigest: string;
  /** Canonical approval id that authorised this settlement. */
  approvalId: string;
}

export interface PayRailResult {
  ok: boolean;
  /** Rail-side reference; null when the rail refused or never ran. */
  railRef: string | null;
  /** Rail-specific failure code (free text, never a secret). */
  code: string;
  message: string;
  /** True when the client only simulates settlement. */
  simulated: boolean;
}

/**
 * The external boundary. Implementations live outside this repo (or in a
 * deployment-specific adapter); the fake below is for tests only.
 */
export interface PayRailClient {
  readonly id: string;
  /** True only for a client that moves real funds. Fakes must report false. */
  readonly live: boolean;
  authorize(request: PayRailAuthorizationRequest): Promise<PayRailResult>;
}

export type SpendStage =
  | "validate"
  | "gate"
  | "approval"
  | "receipt"
  | "rail"
  | "settle";

export type SpendRefusalCode =
  /** The intent itself is malformed (amount, currency, counterparty, wallet). */
  | "invalid_intent"
  /** Guard denied the spend action. */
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
  /** The approval is for a different action, amount, payee or wallet. */
  | "approval_mismatch"
  /** The decision receipt could not be signed or persisted. */
  | "receipt_unavailable"
  /** The rail threw instead of answering. */
  | "rail_unavailable"
  /** The rail answered with a refusal. */
  | "rail_refused"
  /** Settlement happened but the outcome receipt could not be persisted. */
  | "outcome_receipt_unavailable";

export interface SpendOutcome {
  ok: boolean;
  stage: SpendStage;
  code: SpendRefusalCode | null;
  message: string;
  /** True when the rail reported a successful authorization. */
  settled: boolean;
  /** True when the outcome (settle or refuse) is covered by a persisted receipt. */
  receipted: boolean;
  decision?: import("../safety/guard/types.js").GuardDecision;
  approval?: import("../approvals/model.js").ApprovalRecord | null;
  settlement?: PayRailResult;
  receipt?: import("../receipts/schema.js").CanonicalReceipt | null;
  outcomeReceipt?: import("../receipts/schema.js").CanonicalReceipt | null;
}

/** Policy shape for a spend approval record. */
export interface SpendApprovalPolicy {
  riskLevel: ApprovalRiskLevel;
  stepUp: boolean;
  ttlSeconds: number;
}

/** Everything bound into a spend receipt payload (all deterministic). */
export interface SpendReceiptPayloadSource {
  intent: SpendIntent;
  decision: import("../safety/guard/types.js").GuardDecision;
  approval: import("../approvals/model.js").ApprovalRecord | null;
  module: string;
  /** "authorized" | "refused" | "rail_unavailable"; omitted on the decision receipt. */
  outcome?: string;
}

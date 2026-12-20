/**
 * Shared Spend Authority — public types.
 *
 * The local spend ledger tracks metered internal usage credits (model tokens,
 * compute, scans, postage) with fail-closed caps and offline-verifiable
 * receipts. It never holds user funds and is not a payment rail.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const SPEND_RECEIPT_SCHEMA = "dirgha.spend-receipt/1" as const;
export const SPEND_EXPORT_SCHEMA = "dirgha.spend-ledger-export/1" as const;

export const SPEND_CURRENCIES = ["usd_cents", "micro_usdc", "sats"] as const;
export type SpendCurrency = (typeof SPEND_CURRENCIES)[number];

export const SPEND_SCOPE_KINDS = [
  "avatar",
  "team",
  "swarm",
  "relay",
  "scan",
  "session",
  "inbox",
] as const;
export type SpendScopeKind = (typeof SPEND_SCOPE_KINDS)[number];

export type EnvelopeStatus = "active" | "revoked";
export type ReservationStatus = "in_flight" | "committed" | "released";
export type EntryKind = "reserve" | "commit" | "release";
export type ReceiptKind = "reserve" | "commit" | "release";

export interface SpendSignature {
  alg: "Ed25519";
  kid: string;
  value: string;
}

export interface SpendSigner {
  privateKeyPem: string;
  kid: string;
  publicKeyPem?: string;
}

export interface SpendScope {
  kind: SpendScopeKind;
  id: string;
}

export interface SpendEnvelope {
  id: string;
  workspaceId: string;
  scope: SpendScope;
  currency: SpendCurrency;
  perTxCap: number;
  dayCap: number;
  lifetimeCap: number;
  cumulativeCap: number;
  payeeAllowlist: string[] | null;
  expiresAt: string | null;
  policyVersionHash: string;
  status: EnvelopeStatus;
  createdAt: string;
  metadata: Record<string, unknown> | null;
}

export interface CreateEnvelopeInput {
  id?: string;
  workspaceId: string;
  scope: SpendScope;
  currency: SpendCurrency;
  perTxCap: number;
  dayCap: number;
  lifetimeCap: number;
  cumulativeCap: number;
  payeeAllowlist?: string[] | null;
  expiresAt?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface SpendReservation {
  id: string;
  envelopeId: string;
  idempotencyKey: string;
  reserveKey: string;
  actionId: string;
  actionDigest: string;
  amount: number;
  currency: SpendCurrency;
  payee: string | null;
  purpose: string | null;
  status: ReservationStatus;
  dayBucket: string;
  createdAt: string;
  updatedAt: string;
  settlementRef: string | null;
  txHash: string | null;
  releaseReason: string | null;
  committedAt: string | null;
  releasedAt: string | null;
}

export interface SpendEntry {
  seq: number;
  id: string;
  envelopeId: string;
  reservationId: string;
  kind: EntryKind;
  amount: number;
  currency: SpendCurrency;
  dayBucket: string;
  at: string;
  prevHash: string;
  hash: string;
}

export interface SpendLedgerRef {
  entrySeq: number;
  entryHash: string;
}

export interface SpendReceipt {
  schema: typeof SPEND_RECEIPT_SCHEMA;
  receiptId: string;
  kind: ReceiptKind;
  envelopeId: string;
  reservationId: string;
  actionId: string;
  actionDigest: string;
  amount: number;
  currency: SpendCurrency;
  payee: string | null;
  purpose: string | null;
  dayBucket: string;
  status: ReservationStatus;
  settlementRef: string | null;
  txHash: string | null;
  releaseReason: string | null;
  policyVersionHash: string;
  ledger: SpendLedgerRef;
  issuedAt: string;
  issuer: string;
  signature: SpendSignature;
}

export interface SpendAuditEvent {
  seq: number;
  id: string;
  at: string;
  kind: string;
  envelopeId: string | null;
  reservationId: string | null;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
  issuer: string;
  signature: SpendSignature;
}

export interface SpendRemaining {
  perTx: number;
  day: number;
  lifetime: number;
  cumulative: number;
  spendable: number;
}

export interface SpendEnvelopeBalance {
  envelope: SpendEnvelope;
  dayBucket: string;
  reserved: number;
  spent: number;
  released: number;
  lifetimeUsed: number;
  cumulativeUsed: number;
  dayReserved: number;
  daySpent: number;
  dayUsed: number;
  remaining: SpendRemaining;
}

export interface AuthorizeInput {
  envelopeId: string;
  idempotencyKey: string;
  actionId: string;
  actionDigest: string;
  amount: number;
  payee?: string | null;
  purpose?: string | null;
}

export type SpendDenyReason =
  | "INVALID_REQUEST"
  | "INVALID_AMOUNT"
  | "ENVELOPE_NOT_FOUND"
  | "ENVELOPE_EXPIRED"
  | "ENVELOPE_INACTIVE"
  | "POLICY_INVALID"
  | "PAYEE_NOT_ALLOWED"
  | "CAP_PER_TX"
  | "CAP_DAY"
  | "CAP_LIFETIME"
  | "CAP_CUMULATIVE"
  | "CAP_OVERFLOW"
  | "IDEMPOTENCY_CONFLICT"
  | "RESERVATION_NOT_FOUND"
  | "RESERVATION_RELEASED"
  | "ALREADY_COMMITTED"
  | "SETTLEMENT_CONFLICT"
  | "RELEASE_CONFLICT"
  | "INVARIANT_VIOLATION"
  | "CAP_BELOW_USED"
  | "INVALID_CAP_UPDATE"
  | "APPROVAL_ALREADY_APPLIED";

export interface AuthorizeAllowed {
  status: "allowed";
  reservationId: string;
  reservationStatus: ReservationStatus;
  idempotencyKey: string;
  reserveKey: string;
  envelopeId: string;
  amount: number;
  currency: SpendCurrency;
  dayBucket: string;
  policyVersionHash: string;
  receiptId: string;
  remaining: SpendRemaining;
  idempotent: boolean;
  dryRun: boolean;
}

export interface AuthorizeDenied {
  status: "denied" | "conflict";
  reasonCode: SpendDenyReason;
  envelopeId: string;
  policyVersionHash: string | null;
  remaining: SpendRemaining | null;
  detail?: string;
  dryRun: boolean;
}

export type AuthorizeResult = AuthorizeAllowed | AuthorizeDenied;

export interface CommitInput {
  reservationId: string;
  settlementRef: string;
  txHash?: string | null;
}

export interface CommitCommitted {
  status: "committed";
  reservationId: string;
  envelopeId: string;
  settlementRef: string;
  txHash: string | null;
  receipt: SpendReceipt;
  remaining: SpendRemaining | null;
  idempotent: boolean;
  dryRun: boolean;
}

export interface CommitDenied {
  status: "denied" | "conflict";
  reasonCode: SpendDenyReason;
  reservationId: string;
  detail?: string;
  dryRun: boolean;
}

export type CommitResult = CommitCommitted | CommitDenied;

export interface ReleaseInput {
  reservationId: string;
  reason: string;
}

export interface ReleaseReleased {
  status: "released";
  reservationId: string;
  envelopeId: string;
  reason: string;
  receipt: SpendReceipt;
  remaining: SpendRemaining | null;
  idempotent: boolean;
  dryRun: boolean;
}

export interface ReleaseDenied {
  status: "denied" | "conflict";
  reasonCode: SpendDenyReason;
  reservationId: string;
  detail?: string;
  dryRun: boolean;
}

export type ReleaseResult = ReleaseReleased | ReleaseDenied;

export interface UpdateEnvelopeCapsInput {
  envelopeId: string;
  perTxCap?: number;
  dayCap?: number;
  lifetimeCap?: number;
  cumulativeCap?: number;
  reason: string;
  approvalId?: string | null;
}

export interface EnvelopeCapsUpdated {
  status: "updated";
  envelope: SpendEnvelope;
  previousPolicyVersionHash: string;
  auditEvent: SpendAuditEvent;
  idempotent: boolean;
  dryRun: boolean;
}

export interface EnvelopeCapsUpdateDenied {
  status: "denied" | "conflict";
  reasonCode: SpendDenyReason;
  envelopeId: string;
  detail?: string;
  dryRun: boolean;
}

export type EnvelopeCapsUpdateResult = EnvelopeCapsUpdated | EnvelopeCapsUpdateDenied;

export interface SpendExportIssuer {
  kid: string;
  publicKeyFingerprint: string;
  publicKeyPem?: string;
}

export interface SpendExport {
  schema: typeof SPEND_EXPORT_SCHEMA;
  exportedAt: string;
  dryRun: boolean;
  issuer: SpendExportIssuer;
  envelopes: SpendEnvelope[];
  reservations: SpendReservation[];
  entries: SpendEntry[];
  receipts: SpendReceipt[];
  audit: SpendAuditEvent[];
}

export interface SpendVerificationResult {
  ok: boolean;
  errors: string[];
  verified: {
    envelopes: number;
    reservations: number;
    entries: number;
    receipts: number;
    audit: number;
  };
}

export class SpendValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "SpendValidationError";
    this.code = code;
  }
}

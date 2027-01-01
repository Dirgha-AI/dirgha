/**
 * Versioned schema constants and types for Dirgha Receipts.
 *
 * One receipt envelope (`dirgha.receipt/v1`) is shared by every module. The
 * canonical receipt carries no embedded public key: `key_id` names the key
 * the verifier resolves through a trust store or resolver callback.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const RECEIPT_SCHEMA = "dirgha.receipt/v1" as const;
export const CHAIN_ENTRY_SCHEMA = "dirgha.receipt-chain-entry/v1" as const;
export const CHECKPOINT_SCHEMA = "dirgha.receipt-checkpoint/v1" as const;
export const TRUST_STORE_SCHEMA = "dirgha.trust-store/v1" as const;
export const ALGORITHM_ED25519 = "Ed25519" as const;

export const CANONICAL_FIELDS = [
  "schema",
  "kind",
  "key_id",
  "algorithm",
  "payload",
  "payload_sha256",
  "issued_at",
  "nonce",
  "signature",
] as const;

export type ReceiptFormat =
  | "canonical"
  | "labs"
  | "contextdesk"
  | "core"
  | "unknown";

export type TrustLevel =
  | "ed25519-verified"
  | "hmac-verified"
  | "chain-only"
  | "untrusted";

export type VerificationState = "verified" | "legacy-unchecked" | "failed";

export interface CanonicalReceipt {
  schema: typeof RECEIPT_SCHEMA;
  kind: string;
  key_id: string;
  algorithm: typeof ALGORITHM_ED25519;
  payload: Record<string, unknown>;
  payload_sha256: string;
  issued_at: string;
  nonce: string;
  signature: string;
}

export interface ReceiptVerification {
  ok: boolean;
  reason: string;
  format: ReceiptFormat | string;
  /** Canonical receipt kind, present when the record declared one. */
  kind?: string;
  key_id?: string;
  algorithm?: string;
  trust: TrustLevel;
  payload?: Record<string, unknown>;
  receipt_sha256?: string;
  /** CLI-only: whether the kind is in the canonical registry. */
  kind_known?: boolean;
  /** CLI-only: kind-specific, non-secret summary. */
  kind_summary?: {
    kind: string;
    title: string;
    summary: Record<string, unknown>;
  };
  state: VerificationState;
  legacy_unchecked?: boolean;
  receipt_age_seconds?: number | null;
  replay_window_applied?: boolean;
  max_age_seconds?: number;
  freshness_unchecked?: boolean;
  errors?: string[];
}

export interface ReceiptAnchor {
  scheme: string;
  reference: string;
  anchored_at?: string;
}

export interface ChainEntry {
  schema: typeof CHAIN_ENTRY_SCHEMA;
  seq: number;
  prev_hash: string | null;
  receipt: CanonicalReceipt;
  entry_hash: string;
}

export interface UnsignedCheckpoint {
  schema: typeof CHECKPOINT_SCHEMA;
  epoch: number;
  tree_size: number;
  merkle_root: string;
  issued_at: string;
  previous_checkpoint_sha256: string | null;
  key_id: string;
  algorithm: typeof ALGORITHM_ED25519;
  anchor?: ReceiptAnchor;
}

export interface ReceiptCheckpoint extends UnsignedCheckpoint {
  signature: string;
}

export interface CheckpointVerification {
  ok: boolean;
  reason: string;
  key_id?: string;
  algorithm?: string;
  trust: TrustLevel;
  state: VerificationState;
  tree_size?: number;
  merkle_root?: string;
  errors?: string[];
}

export const KIND_RE = /^[a-z][a-z0-9._-]*$/;
export const HEX64_RE = /^[a-f0-9]{64}$/;
export const BASE64_SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

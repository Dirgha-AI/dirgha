/**
 * Canonical dirgha.receipt/v1 sign + verify for the control plane.
 *
 * Reuses the shared RFC 8785 canonicalizer (../lib/crypto.ts) and the workspace
 * Ed25519 key custody (../policies/keys.ts). The envelope and signature
 * encoding match src/receipts/receipt.ts (raw standard base64 over JCS of the
 * unsigned envelope), so "dirgha receipt verify" accepts a receipt emitted here
 * offline when its key_id maps to the workspace public key in a trust store.
 */

import { createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import { recordCanonicalReceipt } from "./record.ts";

export const RECEIPT_SCHEMA = "dirgha.receipt/v1" as const;
export const RECEIPT_ALGORITHM = "Ed25519" as const;
export const GENESIS_HASH = "0".repeat(64);

const KIND_RE = /^[a-z][a-z0-9._-]*$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;
const RECEIPT_FIELDS = ["algorithm", "issued_at", "key_id", "kind", "nonce", "payload", "payload_sha256", "schema", "signature"] as const;

export interface CanonicalReceipt {
  schema: typeof RECEIPT_SCHEMA; kind: string; key_id: string; algorithm: typeof RECEIPT_ALGORITHM;
  payload: Record<string, unknown>; payload_sha256: string; issued_at: string; nonce: string; signature: string;
}
export interface SignReceiptInput {
  kind: string; payload: Record<string, unknown>; keyId: string; privateKeyPem: string; issuedAt?: string; nonce?: string;
}
export interface ReceiptCheck { ok: boolean; reason: string; receipt?: CanonicalReceipt; receiptHash?: string; }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isReceiptKind(value: unknown): value is string {
  return typeof value === "string" && KIND_RE.test(value);
}
export function payloadSha256(payload: Record<string, unknown>): string {
  return sha256Hex(canonicalizeJcs(payload));
}

/** Sign the canonical envelope; signature is base64 Ed25519 over the unsigned JCS bytes. */
export function signCanonicalReceipt(input: SignReceiptInput): CanonicalReceipt {
  if (!isPlainObject(input.payload)) throw new TypeError("payload must be an object");
  if (!isReceiptKind(input.kind)) throw new TypeError("kind must match ^[a-z][a-z0-9._-]*$");
  if (typeof input.keyId !== "string" || input.keyId.trim().length === 0) throw new TypeError("keyId must be non-empty");
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  if (issuedAt.length === 0) throw new TypeError("issuedAt must be non-empty");
  const nonce = input.nonce ?? randomBytes(16).toString("hex");
  if (nonce.length < 16) throw new TypeError("nonce must be at least 16 characters");
  const unsigned = {
    schema: RECEIPT_SCHEMA, kind: input.kind, key_id: input.keyId, algorithm: RECEIPT_ALGORITHM,
    payload: input.payload, payload_sha256: payloadSha256(input.payload), issued_at: issuedAt, nonce,
  };
  const signature = cryptoSign(null, Buffer.from(canonicalizeJcs(unsigned), "utf8"), createPrivateKey(input.privateKeyPem)).toString("base64");
  const receipt: CanonicalReceipt = { ...unsigned, signature };
  recordCanonicalReceipt(receipt, input.privateKeyPem);
  return receipt;
}

/** Fail-closed verification of a canonical receipt against a public key. */
export function verifyCanonicalReceipt(value: unknown, publicKeyPem: string): ReceiptCheck {
  if (!isPlainObject(value)) return { ok: false, reason: "malformed_receipt" };
  const keys = Object.keys(value).sort();
  if (keys.length !== RECEIPT_FIELDS.length || keys.some((key, index) => key !== RECEIPT_FIELDS[index])) {
    return { ok: false, reason: "malformed_receipt" };
  }
  if (value.schema !== RECEIPT_SCHEMA) return { ok: false, reason: "unsupported_schema" };
  if (value.algorithm !== RECEIPT_ALGORITHM) return { ok: false, reason: "unsupported_algorithm" };
  if (!isReceiptKind(value.kind) || typeof value.key_id !== "string" || value.key_id.length === 0) {
    return { ok: false, reason: "malformed_receipt" };
  }
  if (!isPlainObject(value.payload)) return { ok: false, reason: "malformed_receipt" };
  if (typeof value.payload_sha256 !== "string" || !HEX64_RE.test(value.payload_sha256)) {
    return { ok: false, reason: "malformed_receipt" };
  }
  if (typeof value.issued_at !== "string" || value.issued_at.length === 0) return { ok: false, reason: "malformed_receipt" };
  if (typeof value.nonce !== "string" || value.nonce.length < 16) return { ok: false, reason: "malformed_receipt" };
  if (typeof value.signature !== "string" || !SIGNATURE_RE.test(value.signature)) {
    return { ok: false, reason: "signature_invalid" };
  }
  if (payloadSha256(value.payload) !== value.payload_sha256) return { ok: false, reason: "payload_hash_mismatch" };
  const { signature, ...unsigned } = value;
  let valid = false;
  try {
    valid = cryptoVerify(null, Buffer.from(canonicalizeJcs(unsigned), "utf8"), createPublicKey(publicKeyPem), Buffer.from(signature, "base64"));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "signature_invalid" };
  const receipt = value as unknown as CanonicalReceipt;
  return { ok: true, reason: "ok", receipt, receiptHash: sha256Hex(canonicalizeJcs(receipt)) };
}

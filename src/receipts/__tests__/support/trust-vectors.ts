/**
 * Shared deterministic signer helpers for the receipt trust corpora
 * (`receipt-trust-v1.json`, `receipt-trust-clock-v1.json`).
 *
 * Every key is derived from a fixed test-only 32-byte seed, so the corpora are
 * reproducible byte-for-byte and no wall clock or randomness leaks in.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, createPublicKey } from "node:crypto";
import { signReceipt, toPrivateKeyObject, type CanonicalReceipt } from "../../index.js";

/** One fixed payload for every trust-corpus receipt. */
export const TRUST_RUN_PAYLOAD = {
  head_hash: "617e674cc83ca16f8251b87340670fd5eafa4d645a2c8075c1b5138fd82bcf7c",
};

/** Fixed `issued_at` for every trust-corpus receipt (the corpora clock is 2026-12-22). */
export const TRUST_ISSUED_AT = "2026-12-22T00:00:00Z";

/** Raw 32-byte Ed25519 public key (base64) for a test-only 32-byte seed. */
export function publicKeyFor(seed: number): string {
  const der = createPublicKey(toPrivateKeyObject(Buffer.alloc(32, seed))).export({
    format: "der",
    type: "spki",
  });
  return Buffer.from(der.subarray(-32)).toString("base64");
}

/** `key:sha256:<hex>` fingerprint of a base64 raw public key. */
export function fingerprintFor(publicKeyBase64: string): string {
  const raw = Buffer.from(publicKeyBase64, "base64");
  return `key:sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

/** Sign the shared payload with a test-only seed at an explicit `issued_at`. */
export function signTrustReceiptAt(
  name: string,
  keyId: string,
  seed: number,
  issuedAt: string,
): CanonicalReceipt {
  return signReceipt(TRUST_RUN_PAYLOAD, toPrivateKeyObject(Buffer.alloc(32, seed)), {
    keyId,
    kind: "run-record",
    nonce: createHash("sha256").update(`nonce:${name}`).digest("hex").slice(0, 32),
    issuedAt,
  });
}

/** Sign the shared payload with a test-only seed; the nonce derives from `name`. */
export function signTrustReceipt(
  name: string,
  keyId: string,
  seed: number,
): CanonicalReceipt {
  return signTrustReceiptAt(name, keyId, seed, TRUST_ISSUED_AT);
}

/** One `dirgha.trust-store/v1` key entry for a seed, with optional metadata. */
export function keyEntry(
  keyId: string,
  seed: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    algorithm: "Ed25519",
    key_id: keyId,
    public_key: publicKeyFor(seed),
    status: "active",
    ...extra,
  };
}

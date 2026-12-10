/**
 * Signed ledger checkpoints for canonical Dirgha decision receipts (G3).
 *
 * A checkpoint binds the ledger prefix it covers: the receipt count, the
 * digest of the last (head) receipt in that prefix, and a digest over the
 * canonical JSONL of the whole prefix. It is Ed25519-signed under the same
 * ledger key that signs receipts and carries the signer's public-key
 * fingerprint as `issuer`, so verification rejects a rewritten checkpoint.
 *
 * Checkpoints live OUTSIDE the ledger directory (see
 * `evidenceCheckpointPath` in `ledger.ts`): deleting the last N records from
 * the ledger file alone must not also delete the evidence that those records
 * existed. Verification against a checkpoint fails with `truncated` when
 * fewer receipts are present than the checkpoint covers, which is exactly
 * the prefix-truncation attack a bare signed-receipt set cannot detect
 * (every remaining receipt still verifies individually).
 *
 * A checkpoint proves integrity/authorship of the head claim only. It does
 * not prove the receipts are true, safe, or that the ledger is complete
 * beyond the covered count (a ledger longer than the checkpoint is a crash
 * window, not truncation: the prefix up to `count` must still match).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "./canonical.js";

export const EVIDENCE_CHECKPOINT_SCHEMA = "dirgha.evidence-checkpoint/1" as const;

export interface EvidenceCheckpointSignature {
  alg: "Ed25519";
  kid: string;
  value: string;
}

export interface EvidenceCheckpoint {
  schema: typeof EVIDENCE_CHECKPOINT_SCHEMA;
  /** Number of receipts the checkpoint covers. */
  count: number;
  /** SHA-256 (`sha256:<hex>`) of the canonical last receipt in the prefix. */
  headDigest: string;
  /** SHA-256 (`sha256:<hex>`) over the canonical JSONL lines of the prefix. */
  chainDigest: string;
  createdAt: string;
  issuer: string | null;
  signature: EvidenceCheckpointSignature | null;
}

export interface CheckpointVerificationResult {
  ok: boolean;
  errors: string[];
}

type CryptoKey = string | KeyObject;

const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function asPublicKey(publicKey: CryptoKey): KeyObject {
  return typeof publicKey === "string" || publicKey.type !== "public"
    ? createPublicKey(publicKey)
    : publicKey;
}

function prefixedSha256(input: string): string {
  return `sha256:${sha256Hex(input)}`;
}

/** Head digest: SHA-256 over the canonical form of the last receipt. */
export function checkpointHeadDigest(receipts: readonly unknown[]): string {
  if (receipts.length === 0) return prefixedSha256("");
  return prefixedSha256(canonicalizeJcs(receipts[receipts.length - 1]));
}

/** Chain digest: SHA-256 over the canonical JSONL lines of the whole prefix. */
export function checkpointChainDigest(receipts: readonly unknown[]): string {
  return prefixedSha256(receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n"));
}

/** Create an unsigned checkpoint covering `receipts`. Signs nothing. */
export function createEvidenceCheckpoint(
  receipts: readonly unknown[],
  createdAt: string = new Date().toISOString(),
): EvidenceCheckpoint {
  return {
    schema: EVIDENCE_CHECKPOINT_SCHEMA,
    count: receipts.length,
    headDigest: checkpointHeadDigest(receipts),
    chainDigest: checkpointChainDigest(receipts),
    createdAt,
    issuer: null,
    signature: null,
  };
}

function unsignedCheckpointPayload(
  checkpoint: Record<string, unknown>,
): Record<string, unknown> {
  const { signature: _signature, ...payload } = checkpoint;
  return payload;
}

/**
 * Sign a checkpoint. An explicit issuer is preserved; otherwise the issuer
 * is the signing key's fingerprint, mirroring receipt signing. The signed
 * payload is the checkpoint minus `signature` (including `issuer`).
 */
export function signEvidenceCheckpoint(
  checkpoint: EvidenceCheckpoint,
  privateKey: CryptoKey,
  keyId: string,
): EvidenceCheckpoint {
  const issuer = checkpoint.issuer ?? publicKeyFingerprint(privateKey);
  const signed = { ...checkpoint, issuer };
  const payload = unsignedCheckpointPayload(signed as unknown as Record<string, unknown>);
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { ...signed, signature: { alg: "Ed25519", kid: keyId, value: signature } };
}

function structuralErrors(checkpoint: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (checkpoint.schema !== EVIDENCE_CHECKPOINT_SCHEMA) {
    errors.push("unsupported checkpoint schema");
  }
  if (
    typeof checkpoint.count !== "number" ||
    !Number.isSafeInteger(checkpoint.count) ||
    checkpoint.count < 0
  ) {
    errors.push("invalid checkpoint count");
  }
  if (typeof checkpoint.headDigest !== "string" || !SHA256_DIGEST_RE.test(checkpoint.headDigest)) {
    errors.push("invalid checkpoint headDigest");
  }
  if (typeof checkpoint.chainDigest !== "string" || !SHA256_DIGEST_RE.test(checkpoint.chainDigest)) {
    errors.push("invalid checkpoint chainDigest");
  }
  if (!isNonEmptyString(checkpoint.createdAt) || !Number.isFinite(Date.parse(checkpoint.createdAt))) {
    errors.push("invalid checkpoint createdAt");
  }
  return errors;
}

/** Verify a checkpoint's shape, issuer binding, and Ed25519 signature offline. */
export function verifyEvidenceCheckpoint(
  checkpoint: unknown,
  publicKey: CryptoKey,
): CheckpointVerificationResult {
  if (!isRecord(checkpoint)) return { ok: false, errors: ["unsupported checkpoint schema"] };
  const errors = structuralErrors(checkpoint);

  let expectedIssuer: string;
  try {
    expectedIssuer = publicKeyFingerprint(publicKey);
  } catch (error) {
    return {
      ok: false,
      errors: [
        `invalid verification key: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  const signature = checkpoint.signature;
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return { ok: false, errors: [...errors, "missing or unsupported checkpoint signature"] };
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    return { ok: false, errors: [...errors, "incomplete checkpoint signature envelope"] };
  }
  if (!isNonEmptyString(checkpoint.issuer)) {
    errors.push("invalid checkpoint issuer");
  } else if (checkpoint.issuer !== expectedIssuer) {
    errors.push("checkpoint issuer does not match verification key");
  }
  if (!BASE64URL_RE.test(signature.value)) {
    return { ok: false, errors: [...errors, "checkpoint signature encoding invalid"] };
  }
  const signatureBytes = Buffer.from(signature.value, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature.value) {
    return { ok: false, errors: [...errors, "checkpoint signature encoding invalid"] };
  }
  try {
    const payloadBytes = Buffer.from(
      canonicalizeJcs(unsignedCheckpointPayload(checkpoint)),
      "utf8",
    );
    if (!cryptoVerify(null, payloadBytes, asPublicKey(publicKey), signatureBytes)) {
      errors.push("checkpoint signature verification failed");
    }
  } catch (error) {
    errors.push(
      `checkpoint signature verification failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Errors for `receipts` measured against a checkpoint: signature/shape
 * failures first; then `truncated: ...` when fewer receipts are present
 * than the checkpoint covers; then head/chain mismatches naming the
 * checkpoint field that disagrees. A ledger longer than the checkpoint is
 * not an error — only the covered prefix must reproduce it.
 */
export function checkpointReceiptErrors(
  checkpoint: unknown,
  receipts: readonly unknown[],
  publicKey: CryptoKey,
): string[] {
  const verification = verifyEvidenceCheckpoint(checkpoint, publicKey);
  if (!verification.ok) return verification.errors;

  const covering = checkpoint as EvidenceCheckpoint;
  if (receipts.length < covering.count) {
    return [
      `truncated: checkpoint covers ${covering.count} receipts but only ${receipts.length} are present`,
    ];
  }
  const prefix = receipts.slice(0, covering.count);
  const errors: string[] = [];
  if (checkpointHeadDigest(prefix) !== covering.headDigest) {
    errors.push("checkpoint headDigest mismatch");
  }
  if (checkpointChainDigest(prefix) !== covering.chainDigest) {
    errors.push("checkpoint chainDigest mismatch");
  }
  return errors;
}

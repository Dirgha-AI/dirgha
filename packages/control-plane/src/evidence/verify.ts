/**
 * Offline verifier for the canonical `dirgha.evidence-bundle/1` wire format.
 *
 * This package-local implementation mirrors the root evidence verifier so the
 * Control Plane can run from source without importing the agent runtime. A
 * root-side compatibility test signs a real receipt and verifies it here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";

export const BUNDLE_SCHEMA = "dirgha.evidence-bundle/1";
export const RECEIPT_SCHEMA = "dirgha.decision-receipt/1";
export const CHECKPOINT_SCHEMA = "dirgha.evidence-checkpoint/1";
const DECISIONS = new Set(["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"]);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

type VerificationError = string | { index: number; errors: string[] };

export interface EvidenceVerification {
  ok: boolean;
  errors: VerificationError[];
  verified: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function publicKeyFingerprint(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return `key:sha256:${sha256Hex(Buffer.from(der))}`;
}

function receiptErrors(receipt: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (receipt.schema !== RECEIPT_SCHEMA) errors.push("unsupported receipt schema");
  if (typeof receipt.decision !== "string" || !DECISIONS.has(receipt.decision)) errors.push("invalid decision");
  if (typeof receipt.actionDigest !== "string" || !/^sha256:[A-Za-z0-9_-]{16,}$/.test(receipt.actionDigest)) {
    errors.push("invalid action digest");
  }
  if (!isNonEmptyString(receipt.actionId)) errors.push("invalid actionId");
  if (!isNonEmptyString(receipt.reasonCode)) errors.push("invalid reasonCode");
  if (!isRecord(receipt.policy)) errors.push("invalid policy");
  for (const key of ["approvals", "obligations", "evidenceRefs"]) {
    if (!Array.isArray(receipt[key])) errors.push(`invalid ${key}: expected an array`);
  }
  if (!isNonEmptyString(receipt.issuedAt) || !Number.isFinite(Date.parse(receipt.issuedAt))) {
    errors.push("invalid issuedAt");
  }
  return errors;
}

function verifyReceipt(receipt: unknown, publicKeyPem: string, expectedIssuer: string): string[] {
  if (!isRecord(receipt)) return ["unsupported receipt schema"];
  const errors = receiptErrors(receipt);
  const signature = receipt.signature;
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return [...errors, "missing or unsupported signature"];
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    return [...errors, "incomplete signature envelope"];
  }
  if (!isNonEmptyString(receipt.issuer)) errors.push("invalid issuer");
  else if (receipt.issuer !== expectedIssuer) errors.push("issuer does not match verification key");
  if (!BASE64URL_RE.test(signature.value)) {
    return [...errors, "signature encoding invalid"];
  }
  const signatureBytes = Buffer.from(signature.value, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature.value) {
    return [...errors, "signature encoding invalid"];
  }
  try {
    const { signature: _signature, ...payload } = receipt;
    const bytes = Buffer.from(canonicalizeJcs(payload), "utf8");
    if (!cryptoVerify(null, bytes, createPublicKey(publicKeyPem), signatureBytes)) {
      errors.push("signature verification failed");
    }
  } catch (error) {
    errors.push(`signature verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

function prefixedSha256(input: string): string {
  return `sha256:${sha256Hex(input)}`;
}

/** Head digest over the covered prefix, mirroring the root checkpoint module. */
function checkpointHeadDigest(receipts: readonly unknown[]): string {
  if (receipts.length === 0) return prefixedSha256("");
  return prefixedSha256(canonicalizeJcs(receipts[receipts.length - 1]));
}

/** Chain digest over the canonical JSONL lines of the covered prefix. */
function checkpointChainDigest(receipts: readonly unknown[]): string {
  return prefixedSha256(receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n"));
}

function checkpointStructuralErrors(checkpoint: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (checkpoint.schema !== CHECKPOINT_SCHEMA) errors.push("unsupported checkpoint schema");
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

function verifyCheckpointSignature(
  checkpoint: Record<string, unknown>,
  publicKeyPem: string,
  expectedIssuer: string,
): string[] {
  const errors = checkpointStructuralErrors(checkpoint);
  const signature = checkpoint.signature;
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return [...errors, "missing or unsupported checkpoint signature"];
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    return [...errors, "incomplete checkpoint signature envelope"];
  }
  if (!isNonEmptyString(checkpoint.issuer)) {
    errors.push("invalid checkpoint issuer");
  } else if (checkpoint.issuer !== expectedIssuer) {
    errors.push("checkpoint issuer does not match verification key");
  }
  if (!BASE64URL_RE.test(signature.value)) {
    return [...errors, "checkpoint signature encoding invalid"];
  }
  const signatureBytes = Buffer.from(signature.value, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature.value) {
    return [...errors, "checkpoint signature encoding invalid"];
  }
  try {
    const { signature: _signature, ...payload } = checkpoint;
    const bytes = Buffer.from(canonicalizeJcs(payload), "utf8");
    if (!cryptoVerify(null, bytes, createPublicKey(publicKeyPem), signatureBytes)) {
      errors.push("checkpoint signature verification failed");
    }
  } catch (error) {
    errors.push(
      `checkpoint signature verification failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return errors;
}

/**
 * Errors for `receipts` measured against a signed checkpoint, mirroring the
 * root `checkpointReceiptErrors`: signature/shape failures first, then
 * `truncated:` when fewer receipts are present than the checkpoint covers,
 * then head/chain mismatches. A bundle longer than the checkpoint is not an
 * error — only the covered prefix must reproduce it.
 */
function checkpointReceiptErrors(
  checkpoint: unknown,
  receipts: readonly unknown[],
  publicKeyPem: string,
  expectedIssuer: string,
): string[] {
  if (!isRecord(checkpoint)) return ["unsupported checkpoint schema"];
  const verificationErrors = verifyCheckpointSignature(checkpoint, publicKeyPem, expectedIssuer);
  if (verificationErrors.length > 0) return verificationErrors;
  const count = checkpoint.count as number;
  if (receipts.length < count) {
    return [`truncated: checkpoint covers ${count} receipts but only ${receipts.length} are present`];
  }
  const prefix = receipts.slice(0, count);
  const errors: string[] = [];
  if (checkpointHeadDigest(prefix) !== checkpoint.headDigest) {
    errors.push("checkpoint headDigest mismatch");
  }
  if (checkpointChainDigest(prefix) !== checkpoint.chainDigest) {
    errors.push("checkpoint chainDigest mismatch");
  }
  return errors;
}

/** Parse the same JSON bundle representation as the CLI, failing closed. */
export function parseEvidenceBundle(text: string): unknown {
  if (typeof text !== "string") throw new Error("evidence input must be a string");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("malformed evidence JSON");
  }
}

export function verifyEvidenceBundle(bundle: unknown, publicKeyPem: string): EvidenceVerification {
  if (!isRecord(bundle) || bundle.schema !== BUNDLE_SCHEMA || !Array.isArray(bundle.receipts)) {
    return { ok: false, errors: ["unsupported evidence bundle"], verified: 0 };
  }
  let expectedIssuer: string;
  try {
    expectedIssuer = publicKeyFingerprint(publicKeyPem);
  } catch (error) {
    return {
      ok: false,
      errors: [`invalid verification key: ${error instanceof Error ? error.message : String(error)}`],
      verified: 0,
    };
  }
  // A bundle may carry a signed checkpoint (JSON bundles exported from a
  // ledger do). Its failures are bundle-level strings, reported before the
  // per-receipt failures; a truncated bundle names `truncated` here even
  // though every remaining receipt verifies individually. Mirrors the root
  // verifier in src/evidence/decision-receipt.ts.
  const checkpointErrors: string[] =
    bundle.checkpoint !== undefined && bundle.checkpoint !== null
      ? checkpointReceiptErrors(bundle.checkpoint, bundle.receipts, publicKeyPem, expectedIssuer)
      : [];
  if (bundle.receipts.length === 0) {
    return checkpointErrors.length > 0
      ? { ok: false, errors: checkpointErrors, verified: 0 }
      : { ok: false, errors: ["evidence bundle has no receipts"], verified: 0 };
  }
  const errors: VerificationError[] = [...checkpointErrors];
  let verified = 0;
  for (const [index, receipt] of bundle.receipts.entries()) {
    const failures = verifyReceipt(receipt, publicKeyPem, expectedIssuer);
    if (failures.length === 0) verified += 1;
    else errors.push({ index, errors: failures });
  }
  return { ok: errors.length === 0, errors, verified };
}

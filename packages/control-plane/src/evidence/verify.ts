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

const BUNDLE_SCHEMA = "dirgha.evidence-bundle/1";
const RECEIPT_SCHEMA = "dirgha.decision-receipt/1";
const DECISIONS = new Set(["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"]);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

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
  if (bundle.receipts.length === 0) {
    return { ok: false, errors: ["evidence bundle has no receipts"], verified: 0 };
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
  const errors: VerificationError[] = [];
  let verified = 0;
  for (const [index, receipt] of bundle.receipts.entries()) {
    const failures = verifyReceipt(receipt, publicKeyPem, expectedIssuer);
    if (failures.length === 0) verified += 1;
    else errors.push({ index, errors: failures });
  }
  return { ok: errors.length === 0, errors, verified };
}

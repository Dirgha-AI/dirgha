/**
 * Shared Spend Authority — Ed25519 + RFC 8785 signing helpers.
 *
 * Reuses the repository's dependency-free canonical JSON and fingerprint
 * primitives so spend receipts and audit events verify with the same
 * conventions as decision receipts.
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
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "../evidence/canonical.ts";
import { isNonEmptyString, isRecord } from "./policy.ts";
import type { SpendAuditEvent, SpendEntry, SpendSignature } from "./types.ts";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface SignedFields {
  issuer: string;
  signature: SpendSignature;
}

export function publicKeyPemFromPrivate(privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

/**
 * Sign `payload` (which must NOT include `issuer` or `signature`). The issuer
 * fingerprint is derived from the private key and included in the signed
 * canonical bytes.
 */
export function signSpendPayload(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid: string,
): SignedFields {
  if (!isNonEmptyString(kid)) throw new Error("spend signer kid must be non-empty");
  const privateKey = createPrivateKey(privateKeyPem);
  const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  const issuer = publicKeyFingerprint(publicKeyPem);
  const canonical = canonicalizeJcs({ ...payload, issuer });
  const value = cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64url");
  return { issuer, signature: { alg: "Ed25519", kid, value } };
}

export function verifySpendSignature(
  payload: Record<string, unknown>,
  issuer: unknown,
  signature: unknown,
  publicKeyPem: string | KeyObject,
  expectedIssuer: string,
  label: string,
): string[] {
  const errors: string[] = [];
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return [`${label}: missing or unsupported signature`];
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    errors.push(`${label}: incomplete signature envelope`);
    return errors;
  }
  if (!isNonEmptyString(issuer)) {
    errors.push(`${label}: missing issuer`);
  } else if (issuer !== expectedIssuer) {
    errors.push(`${label}: issuer does not match verification key`);
  }
  const value = signature.value;
  if (!BASE64URL_RE.test(value)) {
    errors.push(`${label}: signature encoding invalid`);
    return errors;
  }
  const signatureBytes = Buffer.from(value, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== value) {
    errors.push(`${label}: signature encoding invalid`);
    return errors;
  }
  try {
    const key = typeof publicKeyPem === "string" ? createPublicKey(publicKeyPem) : publicKeyPem;
    const canonical = canonicalizeJcs({ ...payload, issuer });
    if (!cryptoVerify(null, Buffer.from(canonical, "utf8"), key, signatureBytes)) {
      errors.push(`${label}: signature verification failed`);
    }
  } catch (error) {
    errors.push(`${label}: verification error: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

export function expectedIssuerFor(publicKeyPem: string | KeyObject): string {
  return publicKeyFingerprint(publicKeyPem);
}

export function entryCore(entry: Omit<SpendEntry, "hash">): Record<string, unknown> {
  return {
    seq: entry.seq,
    id: entry.id,
    envelopeId: entry.envelopeId,
    reservationId: entry.reservationId,
    kind: entry.kind,
    amount: entry.amount,
    currency: entry.currency,
    dayBucket: entry.dayBucket,
    at: entry.at,
    prevHash: entry.prevHash,
  };
}

export function computeEntryHash(entry: Omit<SpendEntry, "hash">): string {
  return `sha256:${sha256Hex(canonicalizeJcs(entryCore(entry)))}`;
}

export function auditCore(
  event: Omit<SpendAuditEvent, "hash" | "issuer" | "signature">,
): Record<string, unknown> {
  return {
    seq: event.seq,
    id: event.id,
    at: event.at,
    kind: event.kind,
    envelopeId: event.envelopeId,
    reservationId: event.reservationId,
    data: event.data,
    prevHash: event.prevHash,
  };
}

export function computeAuditHash(
  event: Omit<SpendAuditEvent, "hash" | "issuer" | "signature">,
): string {
  return `sha256:${sha256Hex(canonicalizeJcs(auditCore(event)))}`;
}

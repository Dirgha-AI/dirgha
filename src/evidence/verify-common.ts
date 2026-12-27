/**
 * Shared offline verification helpers for the evidence layer: check
 * collection, verification-clock resolution, timestamp ordering and Ed25519
 * envelope signing/verification over RFC 8785 canonical JSON.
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
import { parseTimestampMicros } from "../receipts/trust-store.js";
import { canonicalizeJcs } from "./canonical.js";
import { ReleaseInputError, type ReleaseSignature } from "./release-dossier.js";

export type EvidenceCheckCategory = "integrity" | "completeness";
export type EvidenceCheckResult = "PASS" | "FAIL" | "WARN";

export interface EvidenceCheck {
  id: string;
  category: EvidenceCheckCategory;
  result: EvidenceCheckResult;
  detail: string;
}

export class CheckCollector {
  readonly items: EvidenceCheck[] = [];

  add(id: string, category: EvidenceCheckCategory, passed: boolean, detail: string): void {
    this.items.push({ id, category, result: passed ? "PASS" : "FAIL", detail });
  }

  pass(id: string, detail: string, category: EvidenceCheckCategory = "integrity"): void {
    this.items.push({ id, category, result: "PASS", detail });
  }

  fail(id: string, detail: string, category: EvidenceCheckCategory = "integrity"): void {
    this.items.push({ id, category, result: "FAIL", detail });
  }

  warn(id: string, detail: string): void {
    this.items.push({ id, category: "integrity", result: "WARN", detail });
  }
}

/** Resolve a caller-supplied verification clock to epoch milliseconds. */
export function resolveVerificationNow(now: string | Date | undefined): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) throw new ReleaseInputError("invalid verification time");
    return ms;
  }
  const micros = parseTimestampMicros(now);
  if (micros === null) {
    throw new ReleaseInputError("verification time must be an RFC 3339 timestamp");
  }
  return Math.floor(micros / 1000);
}

/** Epoch milliseconds for an already-validated RFC 3339 timestamp. */
export function timestampMs(value: string): number {
  return Math.floor((parseTimestampMicros(value) ?? 0) / 1000);
}

/** Decode a canonical base64url 64-byte Ed25519 signature, or null. */
export function decodeBase64UrlSignature(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== value) return null;
  return bytes;
}

/** Sign the RFC 8785 canonical JSON of `payload` with Ed25519. */
export function signEd25519Payload(
  payload: unknown,
  privateKey: string | KeyObject,
  keyId: string,
): ReleaseSignature {
  const privateKeyObject =
    typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const value = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");
  return { alg: "Ed25519", kid: keyId, value };
}

/** Verify an Ed25519 signature over the RFC 8785 canonical JSON of `payload`. */
export function verifyEd25519Payload(
  payload: unknown,
  signatureValue: string,
  publicKeyPem: string,
): boolean {
  const signatureBytes = decodeBase64UrlSignature(signatureValue);
  if (signatureBytes === null) return false;
  try {
    return cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(payload), "utf8"),
      createPublicKey(publicKeyPem),
      signatureBytes,
    );
  } catch {
    return false;
  }
}

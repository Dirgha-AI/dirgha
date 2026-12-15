/**
 * Cryptographic signature for a stack lockfile.
 *
 * `verifyLockfile` compares a lock's pledged `artifact.signature` with the
 * module registry's by string equality. That is an identity comparison, not a
 * check: a lock naming any signature verifies as long as the registry agrees,
 * so it proves nothing about who produced the lock.
 *
 * This module signs the lock itself with Ed25519 over RFC 8785 canonical JSON,
 * reusing `src/evidence/canonical.ts`. The signature covers the whole document
 * except the `signature` member, so adding, removing or editing any locked
 * module invalidates it.
 *
 * Backward compatibility is explicit: an unsigned lock passes when the caller
 * does not require a signature, and is refused when it does. A stack whose
 * manifest sets `compatibility.refuseUnsigned` must require one.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canonicalizeJcs } from "../evidence/canonical.js";
import { STACK_LOCK_SCHEMA } from "./types.js";
import type { StackLockfile, StackLockSignature } from "./types.js";

export const LOCK_SIGNATURE_DOMAIN = STACK_LOCK_SCHEMA;
export const LOCK_SIGNATURE_ALG = "Ed25519" as const;

export interface LockSignatureVerification {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The signed payload: the lock with its `signature` member removed. */
function unsignedPayload(lock: Record<string, unknown>): Record<string, unknown> {
  const { signature: _signature, ...payload } = lock;
  return payload;
}

/** Key identity, matching the evidence verifier's fingerprint shape. */
export function lockKeyFingerprint(publicKey: KeyObject | string): string {
  const key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  const der = key.export({ type: "spki", format: "der" });
  return `key:sha256:${createHash("sha256").update(der).digest("hex")}`;
}

/** Sign a lockfile. Returns a new lock; the input is not mutated. */
export function signLockfile(
  lock: StackLockfile,
  privateKeyPem: string,
  keyId?: string,
): StackLockfile {
  if (!isObject(lock) || lock.schema !== STACK_LOCK_SCHEMA) {
    throw new Error("unsupported stack lock schema");
  }
  const bytes = Buffer.from(canonicalizeJcs(unsignedPayload(lock)), "utf8");
  const value = cryptoSign(null, bytes, privateKeyPem).toString("base64url");
  const kid = keyId ?? lockKeyFingerprint(createPublicKey(privateKeyPem));
  const signature: StackLockSignature = {
    alg: LOCK_SIGNATURE_ALG,
    kid,
    domain: LOCK_SIGNATURE_DOMAIN,
    value,
  };
  return { ...lock, signature };
}

/**
 * Verify a lockfile's signature against a pinned public key.
 *
 * Refuses a missing signature, a signature from another domain, any algorithm
 * other than Ed25519 (no downgrade to `none` or HMAC), and any body change since
 * signing. Never throws for bad input; returns `{ ok, errors }`.
 */
export function verifyLockfileSignature(
  lock: unknown,
  publicKeyPem: string,
): LockSignatureVerification {
  if (!isObject(lock)) return { ok: false, errors: ["stack lock must be an object"] };
  if (lock.schema !== STACK_LOCK_SCHEMA) {
    return { ok: false, errors: [`unsupported stack lock schema: ${String(lock.schema)}`] };
  }

  const signature = lock.signature;
  if (!isObject(signature)) return { ok: false, errors: ["stack lock is unsigned"] };

  const errors: string[] = [];
  if (signature.domain !== LOCK_SIGNATURE_DOMAIN) {
    errors.push(`signature domain mismatch: expected ${LOCK_SIGNATURE_DOMAIN}`);
  }
  if (signature.alg !== LOCK_SIGNATURE_ALG) {
    errors.push(`refusing signature algorithm ${String(signature.alg)}; only ${LOCK_SIGNATURE_ALG} is accepted`);
  }
  if (typeof signature.value !== "string" || signature.value.length === 0) {
    errors.push("signature value is missing");
  }
  if (errors.length > 0) return { ok: false, errors };

  let bytes: Buffer;
  try {
    bytes = Buffer.from(canonicalizeJcs(unsignedPayload(lock)), "utf8");
  } catch (error) {
    return { ok: false, errors: [`stack lock is not canonicalisable: ${(error as Error).message}`] };
  }

  let valid = false;
  try {
    valid = cryptoVerify(
      null,
      bytes,
      createPublicKey(publicKeyPem),
      Buffer.from(signature.value as string, "base64url"),
    );
  } catch (error) {
    return { ok: false, errors: [`signature could not be verified: ${(error as Error).message}`] };
  }
  if (!valid) errors.push("signature does not match the lock body or the pinned key");
  return { ok: errors.length === 0, errors };
}

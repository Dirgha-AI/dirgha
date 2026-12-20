/**
 * Shared Ed25519 signing helpers for Dirgha Lab signed artifacts.
 *
 * Accepts PEM strings or Web Crypto CryptoKey objects and uses Node's
 * synchronous Ed25519 primitives. Only node:crypto is used.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  KeyObject,
  sign,
  verify,
} from "node:crypto";

import type { Ed25519Key } from "./crypto.js";

export type { Ed25519Key };

export function parsePrivateEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PRIVATE KEY-----")) return null;
      const parsed = createPrivateKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key instanceof KeyObject) {
      return key.type === "private" && key.asymmetricKeyType === "ed25519" ? key : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "private" || !key.usages.includes("sign")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "private" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

export function parsePublicEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
      const parsed = createPublicKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key instanceof KeyObject) {
      return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "public" || !key.usages.includes("verify")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "public" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

/** Canonical base64 encoding for a 64-byte Ed25519 signature. */
export function isCanonicalEd25519Signature(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 64 && bytes.toString("base64") === value;
}

/** Sign a UTF-8 message and return canonical base64, or null for an invalid key. */
export function signEd25519Message(message: string, key: Ed25519Key | undefined): string | null {
  const privateKey = parsePrivateEd25519Key(key);
  if (privateKey === null) return null;
  return sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64");
}

/** Verify a canonical base64 Ed25519 signature over a UTF-8 message. */
export function verifyEd25519Message(
  message: string,
  signature: string,
  key: Ed25519Key | undefined,
): boolean {
  const publicKey = parsePublicEd25519Key(key);
  if (publicKey === null) return false;
  if (!isCanonicalEd25519Signature(signature)) return false;
  const supplied = Buffer.from(signature, "base64");
  return verify(null, Buffer.from(message, "utf8"), publicKey, supplied);
}

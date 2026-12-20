/**
 * Ed25519 key handling and signature helpers shared across Lab packages.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPrivateKey, createPublicKey, KeyObject, sign, verify, type webcrypto } from "node:crypto";

export type Ed25519Key = string | webcrypto.CryptoKey | KeyObject;

/** Parse a private Ed25519 key from PKCS#8 PEM, a Web Crypto CryptoKey or a KeyObject. */
export function privateEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (key instanceof KeyObject) {
      return key.type === "private" && key.asymmetricKeyType === "ed25519" ? key : null;
    }
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PRIVATE KEY-----")) return null;
      const parsed = createPrivateKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "private" || !key.usages.includes("sign")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "private" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

/** Parse a public Ed25519 key from SPKI PEM, a Web Crypto CryptoKey or a KeyObject. */
export function publicEd25519Key(key: Ed25519Key | undefined): KeyObject | null {
  try {
    if (key instanceof KeyObject) {
      return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : null;
    }
    if (typeof key === "string") {
      if (!key.startsWith("-----BEGIN PUBLIC KEY-----")) return null;
      const parsed = createPublicKey(key);
      return parsed.asymmetricKeyType === "ed25519" ? parsed : null;
    }
    if (key?.algorithm.name !== "Ed25519" || key.type !== "public" || !key.usages.includes("verify")) return null;
    const parsed = KeyObject.from(key);
    return parsed.type === "public" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

/** Derive the SPKI public key PEM from a private Ed25519 key, or null. */
export function publicKeyPemFromPrivate(key: Ed25519Key | undefined): string | null {
  const parsed = privateEd25519Key(key);
  if (parsed === null) return null;
  try {
    return createPublicKey(parsed).export({ type: "spki", format: "pem" }).toString();
  } catch {
    return null;
  }
}

/** Strict canonical base64 for exactly 64 Ed25519 signature bytes. */
export function isCanonicalEd25519Signature(raw: unknown): raw is string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(raw)) return false;
  const bytes = Buffer.from(raw, "base64");
  return bytes.length === 64 && bytes.toString("base64") === raw;
}

export function signEd25519Base64(input: string, key: Ed25519Key): string {
  const parsed = privateEd25519Key(key);
  if (parsed === null) throw new Error("Ed25519 signing requires a valid private CryptoKey or PKCS#8 PEM");
  return sign(null, Buffer.from(input, "utf8"), parsed).toString("base64");
}

export function verifyEd25519Base64(input: string, signature: string, key: Ed25519Key): boolean {
  const parsed = publicEd25519Key(key);
  if (parsed === null || !isCanonicalEd25519Signature(signature)) return false;
  try {
    return verify(null, Buffer.from(input, "utf8"), parsed, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

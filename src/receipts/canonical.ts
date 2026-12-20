/**
 * Canonical JSON, hashing and Ed25519 key helpers for Dirgha Receipts.
 *
 * Reuses the dependency-free RFC 8785 canonicalizer that the evidence layer
 * already ships, so receipts, evidence bundles and checkpoints all canonicalize
 * to the same bytes. No third-party runtime dependencies.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { canonicalizeJcs } from "../evidence/canonical.js";

export { canonicalizeJcs };

export type CryptoKeyInput = string | KeyObject | Uint8Array;

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/** SHA-256 hex of the RFC 8785 canonical JSON of a value. */
export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalizeJcs(value));
}

/** Payload digest used by `dirgha.receipt/v1`. */
export function payloadSha256(payload: unknown): string {
  return canonicalSha256(payload);
}

/** Strict standard base64 decode (padding required, canonical encoding). */
export function decodeBase64Strict(value: unknown): Buffer | null {
  if (typeof value !== "string") return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

/** Strict base64url decode (no padding, canonical encoding). */
export function decodeBase64UrlStrict(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : null;
}

export function encodeBase64(bytes: Buffer | Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawToPublicKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) {
    throw new Error("Ed25519 public key must be exactly 32 bytes");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "spki",
  });
}

function rawToPrivateKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) {
    throw new Error("Ed25519 private key seed must be exactly 32 bytes");
  }
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "pkcs8",
  });
}

/**
 * Coerce a public key into a KeyObject. Accepts PEM text, raw 32-byte
 * Ed25519 keys, base64 raw keys, or an existing KeyObject.
 */
export function toPublicKeyObject(key: CryptoKeyInput): KeyObject {
  if (typeof key === "string") {
    if (key.includes("-----BEGIN")) {
      return createPublicKey(key);
    }
    const decoded = decodeBase64Strict(key);
    if (decoded && decoded.length === 32) {
      return rawToPublicKeyObject(decoded);
    }
    return createPublicKey(key);
  }
  if (key instanceof Uint8Array) {
    if (key.length === 32) return rawToPublicKeyObject(key);
    return createPublicKey({ key: Buffer.from(key), format: "der", type: "spki" });
  }
  if (key.type === "public") return key;
  if (key.type === "private") {
    return createPublicKey(key.export({ type: "pkcs8", format: "pem" }));
  }
  throw new Error("expected an Ed25519 public key");
}

/** Coerce a private key into a KeyObject. Accepts PEM, raw 32-byte seed, base64 seed or KeyObject. */
export function toPrivateKeyObject(key: CryptoKeyInput): KeyObject {
  if (typeof key === "string") {
    if (key.includes("-----BEGIN")) {
      return createPrivateKey(key);
    }
    const decoded = decodeBase64Strict(key);
    if (decoded && decoded.length === 32) {
      return rawToPrivateKeyObject(decoded);
    }
    return createPrivateKey(key);
  }
  if (key instanceof Uint8Array) {
    if (key.length === 32) return rawToPrivateKeyObject(key);
    return createPrivateKey({ key: Buffer.from(key), format: "der", type: "pkcs8" });
  }
  if (key.type === "private") return key;
  throw new Error("expected an Ed25519 private key");
}

/** Raw 32-byte Ed25519 public key material for PEM, raw or KeyObject input. */
export function publicKeyRawBytes(key: CryptoKeyInput): Buffer {
  const keyObject = toPublicKeyObject(key);
  const jwk = keyObject.export({ format: "jwk" }) as { x?: string };
  if (typeof jwk.x !== "string") {
    throw new Error("key is not an Ed25519 public key");
  }
  const raw = decodeBase64UrlStrict(jwk.x);
  if (raw === null || raw.length !== 32) {
    throw new Error("key is not an Ed25519 public key");
  }
  return raw;
}

/** Deterministic short key id derived from raw public key material. */
export function deriveKeyId(key: CryptoKeyInput, prefix = "ed25519"): string {
  return `${prefix}-${sha256Hex(publicKeyRawBytes(key)).slice(0, 16)}`;
}

export function signEd25519(message: Uint8Array, privateKey: CryptoKeyInput): Buffer {
  return cryptoSign(null, Buffer.from(message), toPrivateKeyObject(privateKey));
}

export function verifyEd25519(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: CryptoKeyInput,
): boolean {
  try {
    if (signature.length !== 64) return false;
    return cryptoVerify(
      null,
      Buffer.from(message),
      toPublicKeyObject(publicKey),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
}

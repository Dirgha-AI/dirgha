/**
 * W3C `did:key` encoding and decoding for Ed25519, plus opt-in ML-DSA keys.
 *
 * Implements the did:key method as specified by the W3C Credentials Community
 * Group: `did:key:z` + base58btc(varint(multicodec) || raw public key). The
 * Ed25519 multicodec (`ed25519-pub`, 0xed) has the varint encoding `0xed 0x01`,
 * and per the specification table the only valid multibase header for Ed25519
 * is `z` (base58btc), so each key has exactly one DID.
 *
 * Post-quantum identity keys (FIPS 204 ML-DSA-44 / ML-DSA-65, multicodecs
 * 0x1211 / 0x1212, raw pkEncode bytes 1312 / 1952) are **opt-in** behind
 * `DIRGHA_IDENTITY_PQC=1` or `{ allowPqc: true }`. Without the flag an ML-DSA
 * DID fails closed with `pqc_disabled`; unknown multicodecs always fail closed
 * with `unsupported_multicodec`, exactly as before.
 *
 * Uses Node.js built-ins only. Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";

export const DID_KEY_PREFIX = "did:key:";
export const ED25519_MULTICODEC = 0xed;
export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_MULTICODEC_VARINT = Uint8Array.from([0xed, 0x01]);
export const ML_DSA_44_MULTICODEC = 0x1211;
export const ML_DSA_65_MULTICODEC = 0x1212;
export const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_44_MULTICODEC_VARINT = Uint8Array.from([0x91, 0x24]);
export const ML_DSA_65_MULTICODEC_VARINT = Uint8Array.from([0x92, 0x24]);
/** Environment flag that enables the ML-DSA did:key multicodecs. */
export const IDENTITY_PQC_FLAG = "DIRGHA_IDENTITY_PQC";

export type MlDsaAlgorithm = "ML-DSA-44" | "ML-DSA-65";

export interface DidKeyOptions {
  /** Enable the opt-in ML-DSA multicodecs; defaults to `DIRGHA_IDENTITY_PQC=1`. */
  allowPqc?: boolean;
}

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  [...BASE58_ALPHABET].map((char, index) => [char, index]),
);

export type DidKeyErrorCode =
  | "invalid_did"
  | "invalid_multibase"
  | "unsupported_multicodec"
  | "pqc_disabled"
  | "invalid_public_key_length"
  | "invalid_public_key";

export class DidKeyError extends Error {
  constructor(
    readonly code: DidKeyErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "DidKeyError";
  }
}

export type RawPublicKeyInput = Buffer | Uint8Array | string;

export interface DecodedDidKey {
  did: string;
  algorithm: "Ed25519" | MlDsaAlgorithm;
  /** Raw public key: 32-byte Ed25519, or FIPS 204 pkEncode bytes for ML-DSA. */
  publicKey: Buffer;
  publicKeyHex: string;
  publicKeyBase64: string;
  publicKeyMultibase: string;
}

function base58btcEncode(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) {
    value = value * 256n + BigInt(byte);
  }
  let encoded = "";
  while (value > 0n) {
    const rem = Number(value % 58n);
    encoded = BASE58_ALPHABET[rem]! + encoded;
    value /= 58n;
  }
  let leadingZeros = 0;
  for (const byte of bytes) {
    if (byte !== 0) break;
    leadingZeros += 1;
  }
  return "1".repeat(leadingZeros) + encoded;
}

function base58btcDecode(text: string): Buffer {
  if (text.length === 0) {
    throw new DidKeyError("invalid_multibase", "empty base58btc payload");
  }
  let value = 0n;
  for (const char of text) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) {
      throw new DidKeyError(
        "invalid_multibase",
        `invalid base58btc character ${JSON.stringify(char)}`,
      );
    }
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value % 256n));
    value /= 256n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const char of text) {
    if (char !== "1") break;
    leadingZeros += 1;
  }
  return Buffer.from([...new Array<number>(leadingZeros).fill(0), ...bytes]);
}

function decodeVarint(bytes: Uint8Array): { value: number; length: number } {
  let value = 0;
  let shift = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value, length: index + 1 };
    }
    shift += 7;
    if (shift > 35) {
      throw new DidKeyError("invalid_multibase", "varint is too long");
    }
  }
  throw new DidKeyError("invalid_multibase", "truncated varint");
}

/**
 * Normalise a raw Ed25519 public key from 32 bytes, 64-char hex, or standard /
 * URL-safe base64 into a 32-byte Buffer. Fails closed on anything else.
 */
export function normalizeEd25519PublicKey(input: RawPublicKeyInput): Buffer {
  let raw: Buffer;
  if (typeof input === "string") {
    const text = input.trim();
    if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(text)) {
      raw = Buffer.from(text.replace(/^0x/i, ""), "hex");
    } else if (/^[A-Za-z0-9+/]{43}=$/.test(text) || /^[A-Za-z0-9_-]{43}$/.test(text)) {
      raw = Buffer.from(text, text.includes("-") || text.includes("_") ? "base64url" : "base64");
    } else {
      throw new DidKeyError(
        "invalid_public_key",
        "public key must be 32 bytes, 64-char hex, or base64/base64url",
      );
    }
  } else if (input instanceof Uint8Array) {
    raw = Buffer.from(input);
  } else {
    throw new DidKeyError("invalid_public_key", "unsupported public key input");
  }
  if (raw.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new DidKeyError(
      "invalid_public_key_length",
      `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes, got ${raw.length}`,
    );
  }
  return raw;
}

/** Multibase value (`z...`) for a raw Ed25519 public key. */
export function ed25519PublicKeyMultibase(publicKey: RawPublicKeyInput): string {
  const raw = normalizeEd25519PublicKey(publicKey);
  const payload = Buffer.concat([
    Buffer.from(ED25519_MULTICODEC_VARINT),
    raw,
  ]);
  return `z${base58btcEncode(payload)}`;
}

/** Encode a raw Ed25519 public key as a W3C `did:key` DID. */
export function encodeEd25519DidKey(publicKey: RawPublicKeyInput): string {
  return `${DID_KEY_PREFIX}${ed25519PublicKeyMultibase(publicKey)}`;
}

function extractMultibaseValue(did: string): string {
  if (typeof did !== "string" || !did.startsWith(DID_KEY_PREFIX)) {
    throw new DidKeyError("invalid_did", `expected ${DID_KEY_PREFIX}<multibase>`);
  }
  const rest = did.slice(DID_KEY_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length === 1) return parts[0]!;
  // The method spec allows an explicit positive version segment; 1 is the
  // only version that has ever been defined.
  if (parts.length === 2 && parts[0] === "1") return parts[1]!;
  throw new DidKeyError("invalid_did", "unexpected did:key segments");
}

/**
 * Decode and validate a `did:key` DID, returning the raw Ed25519 public key.
 * Rejects unknown multicodecs, wrong key lengths, non-`z` headers for
 * Ed25519, and non-canonical base64url.
 */
export function decodeEd25519DidKey(did: string): DecodedDidKey {
  const multibaseValue = extractMultibaseValue(did);
  const header = multibaseValue[0];
  if (header !== "z") {
    if (header === "u") {
      throw new DidKeyError(
        "invalid_multibase",
        "Ed25519 did:key values must use the base58btc 'z' multibase header",
      );
    }
    throw new DidKeyError("invalid_multibase", "multibase value must start with 'z'");
  }
  const encoded = multibaseValue.slice(1);
  if (encoded.length === 0) {
    throw new DidKeyError("invalid_multibase", "empty base58btc payload");
  }
  const decoded = base58btcDecode(encoded);
  if (decoded.length < 2) {
    throw new DidKeyError("invalid_multibase", "decoded did:key payload is too short");
  }
  const { value: multicodec, length: varintLength } = decodeVarint(decoded);
  if (multicodec !== ED25519_MULTICODEC) {
    throw new DidKeyError(
      "unsupported_multicodec",
      `unsupported multicodec 0x${multicodec.toString(16)}; only Ed25519 (0xed) is supported`,
    );
  }
  const raw = decoded.subarray(varintLength);
  if (raw.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new DidKeyError(
      "invalid_public_key_length",
      `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes, got ${raw.length}`,
    );
  }
  const publicKey = Buffer.from(raw);
  const canonicalDid = encodeEd25519DidKey(publicKey);
  if (canonicalDid !== did) {
    throw new DidKeyError("invalid_did", "did:key is not in canonical form");
  }
  return {
    did,
    algorithm: "Ed25519",
    publicKey,
    publicKeyHex: publicKey.toString("hex"),
    publicKeyBase64: publicKey.toString("base64"),
    publicKeyMultibase: multibaseValue,
  };
}

/** True when the opt-in ML-DSA multicodecs are enabled (flag or explicit option). */
export function pqcIdentityEnabled(options?: DidKeyOptions): boolean {
  if (options?.allowPqc !== undefined) return options.allowPqc;
  return process.env[IDENTITY_PQC_FLAG] === "1";
}

function mlDsaParams(alg: MlDsaAlgorithm): {
  multicodec: number;
  varint: Uint8Array;
  length: number;
} {
  return alg === "ML-DSA-44"
    ? { multicodec: ML_DSA_44_MULTICODEC, varint: ML_DSA_44_MULTICODEC_VARINT, length: ML_DSA_44_PUBLIC_KEY_BYTES }
    : { multicodec: ML_DSA_65_MULTICODEC, varint: ML_DSA_65_MULTICODEC_VARINT, length: ML_DSA_65_PUBLIC_KEY_BYTES };
}

function mlDsaByMulticodec(
  multicodec: number,
): { algorithm: MlDsaAlgorithm; varint: Uint8Array; length: number } | undefined {
  for (const algorithm of ["ML-DSA-44", "ML-DSA-65"] as const) {
    const params = mlDsaParams(algorithm);
    if (params.multicodec === multicodec) return { algorithm, varint: params.varint, length: params.length };
  }
  return undefined;
}

function normalizeMlDsaPublicKey(input: RawPublicKeyInput, alg: MlDsaAlgorithm): Buffer {
  const { length } = mlDsaParams(alg);
  let raw: Buffer;
  if (typeof input === "string") {
    const text = input.trim().replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) {
      throw new DidKeyError("invalid_public_key", "ML-DSA public key hex must be an even number of hex characters");
    }
    raw = Buffer.from(text, "hex");
  } else if (input instanceof Uint8Array) {
    raw = Buffer.from(input);
  } else {
    throw new DidKeyError("invalid_public_key", "unsupported public key input");
  }
  if (raw.length !== length) {
    throw new DidKeyError(
      "invalid_public_key_length",
      `${alg} public key must be ${length} bytes, got ${raw.length}`,
    );
  }
  return raw;
}

/** Multibase value (`z...`) for a raw ML-DSA public key; requires the PQC flag. */
export function mlDsaPublicKeyMultibase(
  publicKey: RawPublicKeyInput,
  alg: MlDsaAlgorithm,
  options?: DidKeyOptions,
): string {
  if (!pqcIdentityEnabled(options)) {
    throw new DidKeyError("pqc_disabled", `${alg} did:key is opt-in: set ${IDENTITY_PQC_FLAG}=1`);
  }
  const raw = normalizeMlDsaPublicKey(publicKey, alg);
  const payload = Buffer.concat([Buffer.from(mlDsaParams(alg).varint), raw]);
  return `z${base58btcEncode(payload)}`;
}

/** Encode a raw ML-DSA public key (pkEncode bytes) as a `did:key` DID; requires the PQC flag. */
export function encodeMlDsaDidKey(
  publicKey: RawPublicKeyInput,
  alg: MlDsaAlgorithm,
  options?: DidKeyOptions,
): string {
  return `${DID_KEY_PREFIX}${mlDsaPublicKeyMultibase(publicKey, alg, options)}`;
}

/**
 * Decode a `did:key` of either primitive. Ed25519 always decodes; ML-DSA-44 / ML-DSA-65
 * decode only when the PQC flag is on (`DIRGHA_IDENTITY_PQC=1` or `{ allowPqc: true }`),
 * otherwise they fail closed with `pqc_disabled`. Unknown multicodecs always fail closed.
 */
export function decodeDidKey(did: string, options?: DidKeyOptions): DecodedDidKey {
  const multibaseValue = extractMultibaseValue(did);
  const header = multibaseValue[0];
  if (header !== "z") {
    if (header === "u") {
      throw new DidKeyError(
        "invalid_multibase",
        "did:key values must use the base58btc 'z' multibase header",
      );
    }
    throw new DidKeyError("invalid_multibase", "multibase value must start with 'z'");
  }
  const encoded = multibaseValue.slice(1);
  if (encoded.length === 0) {
    throw new DidKeyError("invalid_multibase", "empty base58btc payload");
  }
  const decoded = base58btcDecode(encoded);
  if (decoded.length < 2) {
    throw new DidKeyError("invalid_multibase", "decoded did:key payload is too short");
  }
  const { value: multicodec, length: varintLength } = decodeVarint(decoded);
  if (multicodec === ED25519_MULTICODEC) {
    return decodeEd25519DidKey(did);
  }
  const pq = mlDsaByMulticodec(multicodec);
  if (pq === undefined) {
    throw new DidKeyError(
      "unsupported_multicodec",
      `unsupported multicodec 0x${multicodec.toString(16)}; supported: Ed25519 (0xed), ML-DSA-44 (0x1211), ML-DSA-65 (0x1212)`,
    );
  }
  if (!pqcIdentityEnabled(options)) {
    throw new DidKeyError(
      "pqc_disabled",
      `${pq.algorithm} did:key is opt-in: set ${IDENTITY_PQC_FLAG}=1 (or pass { allowPqc: true })`,
    );
  }
  const raw = decoded.subarray(varintLength);
  if (raw.length !== pq.length) {
    throw new DidKeyError(
      "invalid_public_key_length",
      `${pq.algorithm} public key must be ${pq.length} bytes, got ${raw.length}`,
    );
  }
  const publicKey = Buffer.from(raw);
  const canonicalDid = encodeMlDsaDidKey(publicKey, pq.algorithm, options);
  if (canonicalDid !== did) {
    throw new DidKeyError("invalid_did", "did:key is not in canonical form");
  }
  return {
    did,
    algorithm: pq.algorithm,
    publicKey,
    publicKeyHex: publicKey.toString("hex"),
    publicKeyBase64: publicKey.toString("base64"),
    publicKeyMultibase: multibaseValue,
  };
}

/**
 * Expand a did:key into the W3C DID Document verification-method subset.
 * Deterministic and offline; no registry lookup exists.
 */
export function resolveDidKeyDocument(did: string, options?: DidKeyOptions): Record<string, unknown> {
  const decoded = decodeDidKey(did, options);
  const fragment = decoded.publicKeyMultibase;
  const vmId = `${decoded.did}#${fragment}`;
  return {
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: decoded.did,
    verificationMethod: [
      {
        id: vmId,
        type: "Multikey",
        controller: decoded.did,
        publicKeyMultibase: decoded.publicKeyMultibase,
      },
    ],
    authentication: [vmId],
    assertionMethod: [vmId],
    capabilityDelegation: [vmId],
    capabilityInvocation: [vmId],
  };
}

/**
 * Short deterministic identifier from a did:key, for display and logs.
 * Not a trust decision; use the full DID or key fingerprint for that.
 */
export function didKeyShortId(did: string): string {
  const digest = createHash("sha256").update(did, "utf8").digest("hex");
  return `did-key:${digest.slice(0, 16)}`;
}

/** True when `value` looks like a did:key DID and decodes as Ed25519. */
export function isEd25519DidKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    decodeEd25519DidKey(value);
    return true;
  } catch {
    return false;
  }
}

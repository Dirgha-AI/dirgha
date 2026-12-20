/**
 * Ed25519 identity key generation, import/export, signing and fingerprinting.
 *
 * Keys are raw 32-byte Ed25519 seeds/public keys (the same wire material used
 * by did:key, the Science trust store, and Dirgha host keys). PEM PKCS#8 /
 * SPKI keys are also accepted on import for callers that already hold PEM.
 *
 * Node.js built-ins only. Licensed under the Apache License, Version 2.0.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  decodeEd25519DidKey,
  encodeEd25519DidKey,
  normalizeEd25519PublicKey,
  type RawPublicKeyInput,
} from "./did-key.js";

export const IDENTITY_KEY_SCHEMA = "dirgha.identity.key/v1";
export const IDENTITY_ALGORITHM_ED25519 = "Ed25519";

/** PKCS#8 DER prefix wrapping a raw 32-byte Ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
/** SPKI DER prefix wrapping a raw 32-byte Ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type RawKeyInput = Buffer | Uint8Array | string;
export type { RawPublicKeyInput } from "./did-key.js";

export interface IdentityKeyRecord {
  schema: typeof IDENTITY_KEY_SCHEMA;
  keyId: string;
  did: string;
  algorithm: typeof IDENTITY_ALGORITHM_ED25519;
  publicKey: Buffer;
  privateKey?: Buffer;
  createdAt: string;
  publicKeyBase64: string;
  publicKeyHex: string;
  /** `sha256:<hex>` over the raw 32-byte public key. */
  fingerprint: string;
}

export interface IdentityKeypair extends IdentityKeyRecord {
  privateKey: Buffer;
}

/** JSON-serialisable export shape (`dirgha.identity.key/v1`). */
export interface IdentityKeyBundle {
  schema?: typeof IDENTITY_KEY_SCHEMA;
  key_id?: string;
  did?: string;
  algorithm?: "Ed25519";
  public_key?: string;
  private_key?: string;
  created_at?: string;
}

export class IdentityKeyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "IdentityKeyError";
  }
}

function sha256HexOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function looksLikePem(text: string): boolean {
  return text.includes("-----BEGIN ");
}

/** Normalise a raw 32-byte Ed25519 seed from bytes, hex, base64 or PKCS#8 PEM. */
export function normalizeEd25519Seed(input: RawKeyInput): Buffer {
  let raw: Buffer;
  if (typeof input === "string") {
    const text = input.trim();
    if (looksLikePem(text)) {
      try {
        const der = createPrivateKey(text).export({ format: "der", type: "pkcs8" });
        raw = Buffer.from(der).subarray(-32);
      } catch (error) {
        throw new IdentityKeyError(
          "invalid_private_key",
          `cannot parse PKCS#8 Ed25519 private key: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(text)) {
      raw = Buffer.from(text.replace(/^0x/i, ""), "hex");
    } else if (/^[A-Za-z0-9+/]{43}=$/.test(text) || /^[A-Za-z0-9_-]{43}$/.test(text)) {
      raw = Buffer.from(
        text,
        text.includes("-") || text.includes("_") ? "base64url" : "base64",
      );
    } else {
      throw new IdentityKeyError(
        "invalid_private_key",
        "private key must be a 32-byte seed (hex/base64) or PKCS#8 PEM",
      );
    }
  } else if (input instanceof Uint8Array) {
    raw = Buffer.from(input);
  } else {
    throw new IdentityKeyError("invalid_private_key", "unsupported private key input");
  }
  if (raw.length !== 32) {
    throw new IdentityKeyError(
      "invalid_private_key_length",
      `Ed25519 private key must be 32 bytes, got ${raw.length}`,
    );
  }
  return raw;
}

/** Normalise a public key from raw/hex/base64, PEM SPKI, or a did:key DID. */
export function normalizeIdentityPublicKey(input: RawPublicKeyInput): Buffer {
  if (typeof input === "string") {
    const text = input.trim();
    if (text.startsWith("did:key:")) {
      return decodeEd25519DidKey(text).publicKey;
    }
    if (looksLikePem(text)) {
      try {
        const der = createPublicKey(text).export({ format: "der", type: "spki" });
        return normalizeEd25519PublicKey(Buffer.from(der).subarray(-32));
      } catch (error) {
        throw new IdentityKeyError(
          "invalid_public_key",
          `cannot parse SPKI Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return normalizeEd25519PublicKey(input);
}

function privateKeyObject(seed: Buffer): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyObject(publicKey: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
    format: "der",
    type: "spki",
  });
}

/** Derive the raw 32-byte Ed25519 public key from a 32-byte seed. */
export function deriveEd25519PublicKey(seedInput: RawKeyInput): Buffer {
  const seed = normalizeEd25519Seed(seedInput);
  const spki = createPublicKey(privateKeyObject(seed)).export({
    format: "der",
    type: "spki",
  });
  return Buffer.from(spki).subarray(-32);
}

/**
 * `sha256:<hex>` fingerprint over the raw 32-byte public key. This is the
 * Dirgha ID fingerprint; it is distinct from the SPKI-DER fingerprint used
 * by decision receipts, which hashes the DER wrapper instead.
 */
export function keyFingerprint(publicKey: RawPublicKeyInput): string {
  const raw = normalizeIdentityPublicKey(publicKey);
  return `sha256:${sha256HexOf(raw)}`;
}

/**
 * Deterministic short key id: `ed25519-<first 16 hex of sha256(raw key)>`.
 * Matches the Science trust store's derived key id convention so a key
 * imported from either side keeps the same id when none is supplied.
 */
export function deriveKeyId(publicKey: RawPublicKeyInput, prefix = "ed25519"): string {
  const raw = normalizeIdentityPublicKey(publicKey);
  return `${prefix}-${sha256HexOf(raw).slice(0, 16)}`;
}

export interface GenerateIdentityKeyOptions {
  /** Deterministic 32-byte seed (tests/vectors only). Omit for CSPRNG. */
  seed?: RawKeyInput;
  keyId?: string;
  createdAt?: string;
}

export function buildIdentityKeyRecord(
  publicKeyInput: RawPublicKeyInput,
  options: {
    keyId?: string;
    createdAt?: string;
    privateKey?: RawKeyInput;
    verifyPrivateKey?: boolean;
  } = {},
): IdentityKeyRecord {
  const publicKey = normalizeIdentityPublicKey(publicKeyInput);
  const did = encodeEd25519DidKey(publicKey);
  const keyId = options.keyId?.trim() || deriveKeyId(publicKey);
  if (!keyId) {
    throw new IdentityKeyError("invalid_key_id", "key_id must be non-empty");
  }
  let privateKey: Buffer | undefined;
  if (options.privateKey !== undefined) {
    privateKey = normalizeEd25519Seed(options.privateKey);
    if (options.verifyPrivateKey !== false) {
      const derived = deriveEd25519PublicKey(privateKey);
      if (!derived.equals(publicKey)) {
        throw new IdentityKeyError(
          "key_mismatch",
          "private key does not derive the supplied public key",
        );
      }
    }
  }
  return {
    schema: IDENTITY_KEY_SCHEMA,
    keyId,
    did,
    algorithm: IDENTITY_ALGORITHM_ED25519,
    publicKey,
    ...(privateKey ? { privateKey } : {}),
    createdAt: options.createdAt ?? new Date().toISOString(),
    publicKeyBase64: publicKey.toString("base64"),
    publicKeyHex: publicKey.toString("hex"),
    fingerprint: `sha256:${sha256HexOf(publicKey)}`,
  };
}

/** Generate a fresh Ed25519 identity keypair (CSPRNG unless `seed` given). */
export function generateIdentityKeypair(
  options: GenerateIdentityKeyOptions = {},
): IdentityKeypair {
  const seed = options.seed !== undefined ? normalizeEd25519Seed(options.seed) : randomBytes(32);
  const publicKey = deriveEd25519PublicKey(seed);
  const record = buildIdentityKeyRecord(publicKey, {
    keyId: options.keyId,
    createdAt: options.createdAt,
    privateKey: seed,
    verifyPrivateKey: false,
  });
  return record as IdentityKeypair;
}

/** Build a public-only identity record (no private key) from any public form. */
export function identityFromPublicKey(
  publicKey: RawPublicKeyInput,
  options: { keyId?: string; createdAt?: string } = {},
): IdentityKeyRecord {
  return buildIdentityKeyRecord(publicKey, options);
}

/** Export a key record as a JSON-serialisable bundle; private key only on request. */
export function exportIdentityKey(
  key: IdentityKeyRecord,
  options: { includePrivate?: boolean } = {},
): Required<Pick<IdentityKeyBundle, "schema" | "key_id" | "did" | "algorithm" | "public_key" | "created_at">> & Pick<IdentityKeyBundle, "private_key"> {
  const publicKey = normalizeIdentityPublicKey(key.publicKey);
  const did = encodeEd25519DidKey(publicKey);
  if (key.did !== did) {
    throw new IdentityKeyError("did_mismatch", "record did does not match public key");
  }
  const bundle: IdentityKeyBundle = {
    schema: IDENTITY_KEY_SCHEMA,
    key_id: key.keyId,
    did,
    algorithm: IDENTITY_ALGORITHM_ED25519,
    public_key: publicKey.toString("base64"),
    created_at: key.createdAt,
  };
  if (options.includePrivate) {
    if (!key.privateKey) {
      throw new IdentityKeyError("private_key_absent", "no private key material to export");
    }
    const seed = normalizeEd25519Seed(key.privateKey);
    if (!deriveEd25519PublicKey(seed).equals(publicKey)) {
      throw new IdentityKeyError("key_mismatch", "private key does not match public key");
    }
    bundle.private_key = seed.toString("base64");
  }
  return bundle as ReturnType<typeof exportIdentityKey>;
}

/**
 * Import an identity key from a JSON bundle or raw private/public material.
 * Fails closed if a supplied DID does not match the key, or if both private
 * and public material are present but do not match.
 */
export function importIdentityKey(
  input: IdentityKeyBundle | RawKeyInput,
  options: { keyId?: string; createdAt?: string } = {},
): IdentityKeyRecord {
  if (
    input !== null &&
    typeof input === "object" &&
    !(input instanceof Uint8Array) &&
    !Buffer.isBuffer(input)
  ) {
    const bundle = input as IdentityKeyBundle;
    const allowed = new Set([
      "schema",
      "key_id",
      "did",
      "algorithm",
      "public_key",
      "private_key",
      "created_at",
    ]);
    for (const key of Object.keys(bundle)) {
      if (!allowed.has(key)) {
        throw new IdentityKeyError("unknown_field", `unknown key bundle field: ${key}`);
      }
    }
    if (bundle.schema !== undefined && bundle.schema !== IDENTITY_KEY_SCHEMA) {
      throw new IdentityKeyError(
        "unsupported_schema",
        `unsupported key bundle schema: ${String(bundle.schema)}`,
      );
    }
    if (bundle.algorithm !== undefined && bundle.algorithm !== IDENTITY_ALGORITHM_ED25519) {
      throw new IdentityKeyError(
        "unsupported_algorithm",
        `unsupported key algorithm: ${String(bundle.algorithm)}`,
      );
    }
    let seed: Buffer | undefined;
    if (bundle.private_key !== undefined) {
      seed = normalizeEd25519Seed(bundle.private_key);
    }
    let publicKey: Buffer | undefined;
    if (bundle.public_key !== undefined) {
      publicKey = normalizeIdentityPublicKey(bundle.public_key);
    } else if (seed) {
      publicKey = deriveEd25519PublicKey(seed);
    } else {
      throw new IdentityKeyError(
        "missing_key_material",
        "key bundle must include public_key or private_key",
      );
    }
    if (seed && !deriveEd25519PublicKey(seed).equals(publicKey)) {
      throw new IdentityKeyError(
        "key_mismatch",
        "private_key does not match public_key",
      );
    }
    const derivedDid = encodeEd25519DidKey(publicKey);
    if (bundle.did !== undefined && bundle.did !== derivedDid) {
      throw new IdentityKeyError(
        "did_mismatch",
        `did ${bundle.did} does not match key (expected ${derivedDid})`,
      );
    }
    const keyId = options.keyId ?? bundle.key_id;
    const createdAt = options.createdAt ?? bundle.created_at;
    return buildIdentityKeyRecord(publicKey, {
      keyId,
      createdAt,
      privateKey: seed,
      verifyPrivateKey: false,
    });
  }

  // Raw material: 32-byte seed if it is private, or public key material.
  // Raw buffers/strings are treated as private seeds here (the common import
  // path); callers importing public material use identityFromPublicKey.
  const seed = normalizeEd25519Seed(input as RawKeyInput);
  return buildIdentityKeyRecord(deriveEd25519PublicKey(seed), {
    keyId: options.keyId,
    createdAt: options.createdAt,
    privateKey: seed,
    verifyPrivateKey: false,
  });
}

/** Sign bytes (or UTF-8 text) with an Ed25519 seed / PKCS#8 PEM. */
export function signEd25519(message: string | Buffer | Uint8Array, privateKey: RawKeyInput): Buffer {
  const seed = normalizeEd25519Seed(privateKey);
  const bytes = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
  return cryptoSign(null, bytes, privateKeyObject(seed));
}

function signatureBytes(signature: string | Buffer | Uint8Array): Buffer {
  if (typeof signature === "string") {
    const text = signature.trim();
    const b64 = text.startsWith("ed25519:") ? text.slice("ed25519:".length) : text;
    if (/^[0-9a-fA-F]{128}$/.test(b64)) return Buffer.from(b64, "hex");
    return Buffer.from(b64, "base64");
  }
  return Buffer.from(signature);
}

/** Verify an Ed25519 signature; returns false on any malformed input. */
export function verifyEd25519(
  message: string | Buffer | Uint8Array,
  signature: string | Buffer | Uint8Array,
  publicKey: RawPublicKeyInput,
): boolean {
  try {
    const rawPublic = normalizeIdentityPublicKey(publicKey);
    const sig = signatureBytes(signature);
    if (sig.length !== 64) return false;
    const bytes = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
    return cryptoVerify(null, bytes, publicKeyObject(rawPublic), sig);
  } catch {
    return false;
  }
}

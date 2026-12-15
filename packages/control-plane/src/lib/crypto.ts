/**
 * Shared cryptography for the control plane: RFC 8785 canonical JSON, Ed25519
 * signing (same wire format Lokahi uses: `ed25519:<base64>` plus a signer key
 * fingerprint), SHA-256 hashing and AES-256-GCM secret storage.
 *
 * Node's own crypto only — no third-party dependency, no handwritten curve
 * arithmetic. The canonicalisation rules are RFC 8785 §3.2: object keys sorted
 * by UTF-16 code unit, shortest round-trip numbers, no insignificant space.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";

export function canonicalizeJcs(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("RFC-8785 JCS cannot serialize non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",")}]`;
  }
  if (type === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJcs(record[key])}`).join(",")}}`;
  }
  throw new Error(`RFC-8785 JCS cannot serialize a value of type "${type}"`);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export interface Ed25519Keypair {
  publicKeyPem: string;
  privateKeyPem: string;
  keyFingerprintSha256: string;
}

export function generateEd25519Keypair(): Ed25519Keypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyFingerprintSha256: fingerprintOfPublicKey(publicKey),
  };
}

/**
 * Signature algorithm identifiers carried in a signed envelope's `alg` field.
 * `ed25519` is implemented today; the ML-DSA ids are recognised and reserved for the
 * post-quantum migration — verifiers refuse them explicitly, never silently fall back.
 */
export type SignatureAlg = "ed25519" | "ml-dsa-44" | "ml-dsa-65";

export const SIGNATURE_ALG_ED25519: SignatureAlg = "ed25519";
export const SIGNATURE_ALG_ML_DSA_44: SignatureAlg = "ml-dsa-44";
export const SIGNATURE_ALG_ML_DSA_65: SignatureAlg = "ml-dsa-65";

export type SignatureAlgResolution =
  | { ok: true; alg: SignatureAlg }
  | { ok: false; reason: string };

/**
 * Dispatch on an envelope's `alg` field, fail-closed. Absent `alg` is a legacy envelope
 * and resolves to Ed25519; unknown values are rejected; reserved ML-DSA identifiers are
 * an explicit unimplemented error.
 */
export function resolveSignatureAlg(value: unknown): SignatureAlgResolution {
  if (value === undefined) return { ok: true, alg: SIGNATURE_ALG_ED25519 };
  if (value === SIGNATURE_ALG_ED25519) return { ok: true, alg: SIGNATURE_ALG_ED25519 };
  if (value === SIGNATURE_ALG_ML_DSA_44 || value === SIGNATURE_ALG_ML_DSA_65) {
    return { ok: false, reason: `signature_alg_unimplemented:${String(value)}` };
  }
  return { ok: false, reason: `unsupported_signature_alg:${String(value)}` };
}

export function fingerprintOfPublicKey(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return sha256Hex(Buffer.from(der));
}

/** Sign the RFC 8785 canonical form of `payload`. */
export function signCanonical(payload: unknown, privateKeyPem: string): string {
  const signature = cryptoSign(null, Buffer.from(canonicalizeJcs(payload), "utf8"), createPrivateKey(privateKeyPem));
  return `ed25519:${signature.toString("base64")}`;
}

export function verifyCanonical(payload: unknown, signature: string, publicKeyPem: string): boolean {
  if (!signature.startsWith("ed25519:")) return false;
  const bytes = Buffer.from(signature.slice("ed25519:".length), "base64");
  if (bytes.length === 0) return false;
  try {
    return cryptoVerify(null, Buffer.from(canonicalizeJcs(payload), "utf8"), createPublicKey(publicKeyPem), bytes);
  } catch {
    return false;
  }
}

export interface SignedManifestResult {
  signedManifest: Record<string, unknown>;
  canonicalSha256: string;
  signerFingerprint: string;
}

/**
 * Sign a Lokahi/Ahimsa manifest exactly the way `dirgha policy sign` does:
 * strip the old signature, add `signature_algorithm` + `signer_key_fingerprint`,
 * canonicalise, sign, and attach `signature: "ed25519:<base64>"`.
 */
export function signManifest(manifest: Record<string, unknown>, privateKeyPem: string): SignedManifestResult {
  const body: Record<string, unknown> = { ...manifest };
  delete body.signature;
  const fingerprint = fingerprintOfPublicKey(
    createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" }) as string,
  );
  const toSign = {
    ...body,
    signature_algorithm: "RFC8785-Ed25519",
    alg: SIGNATURE_ALG_ED25519,
    signer_key_fingerprint: fingerprint,
  };
  const canonical = canonicalizeJcs(toSign);
  const signature = cryptoSign(null, Buffer.from(canonical, "utf8"), createPrivateKey(privateKeyPem));
  return {
    signedManifest: {
      ...toSign,
      signature: `ed25519:${signature.toString("base64")}`,
    },
    canonicalSha256: sha256Hex(canonical),
    signerFingerprint: fingerprint,
  };
}

export interface ManifestVerification {
  valid: boolean;
  reason?: string;
  signerKeyFingerprint?: string;
  /** The dispatched signature algorithm (`ed25519`), including the legacy default. */
  alg?: SignatureAlg;
}

/** Verify a Lokahi manifest signature, fail-closed on any malformed input. */
export function verifyManifest(manifest: Record<string, unknown>, publicKeyPem: string): ManifestVerification {
  // Dispatch on the signed `alg` field first: unknown algorithms fail closed and
  // reserved ML-DSA identifiers are an explicit unimplemented error, never a silent
  // Ed25519 fallback. Absent `alg` resolves to legacy Ed25519.
  const algResolution = resolveSignatureAlg(manifest.alg);
  if (!algResolution.ok) {
    return { valid: false, reason: algResolution.reason };
  }
  const signature = manifest.signature;
  if (typeof signature !== "string" || !signature.startsWith("ed25519:")) {
    return { valid: false, reason: "signature_format_invalid" };
  }
  try {
    const fingerprint = fingerprintOfPublicKey(publicKeyPem);
    if (typeof manifest.signer_key_fingerprint === "string" && manifest.signer_key_fingerprint !== fingerprint) {
      return { valid: false, reason: "signer_fingerprint_mismatch" };
    }
    const body: Record<string, unknown> = { ...manifest };
    delete body.signature;
    const ok = cryptoVerify(
      null,
      Buffer.from(canonicalizeJcs(body), "utf8"),
      createPublicKey(publicKeyPem),
      Buffer.from(signature.slice("ed25519:".length), "base64"),
    );
    if (!ok) return { valid: false, reason: "ed25519_verification_failed" };
    return { valid: true, signerKeyFingerprint: fingerprint, alg: algResolution.alg };
  } catch (error) {
    return { valid: false, reason: `crypto_verify_error:${error instanceof Error ? error.message : String(error)}` };
  }
}

function masterKeyBytes(masterKey: string): Buffer {
  const trimmed = masterKey.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through to the hash derivation
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

/**
 * AES-GCM authentication tag length, in bytes. Pinned to the full 128 bits so a
 * truncated tag cannot be accepted: Node otherwise honours whatever tag length
 * `setAuthTag` is handed, and a short tag silently drops forgery resistance from
 * 2^128 to 2^(8·len).
 */
export const GCM_AUTH_TAG_LENGTH = 16;

/** AES-256-GCM: `v1.<iv b64>.<tag b64>.<ciphertext b64>`. */
export function encryptSecret(plaintext: string, masterKey: string): string {
  const key = masterKeyBytes(masterKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_AUTH_TAG_LENGTH });
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${ciphertext.toString("base64")}`;
}

export function decryptSecret(payload: string, masterKey: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("malformed_ciphertext");
  const [, ivPart, tagPart, dataPart] = parts as [string, string, string, string];
  const tag = Buffer.from(tagPart, "base64");
  // Fail closed on any tag that is not the full 128 bits before Node can accept
  // a truncated one. Combined with `authTagLength` on the decipher this rejects
  // short tags outright instead of verifying against them.
  if (tag.length !== GCM_AUTH_TAG_LENGTH) throw new Error("invalid_auth_tag_length");
  const decipher = createDecipheriv("aes-256-gcm", masterKeyBytes(masterKey), Buffer.from(ivPart, "base64"), {
    authTagLength: GCM_AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64")), decipher.final()]).toString("utf8");
}

export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** 248 = 4 × 62; bytes at or above it are rejected to keep the draw uniform. */
const BASE62_REJECT_FROM = 248;

/** A uniform base62 string, for secrets that end up in a URL. */
export function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= BASE62_REJECT_FROM) continue;
      out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

/**
 * Canonical `dirgha.receipt/v1` emit + offline verification.
 *
 * One envelope shape is shared across modules: versioned schema, RFC 8785
 * canonical JSON, SHA-256 payload binding and an Ed25519 signature. Canonical
 * receipts never embed a public key; `key_id` resolves through a trust store
 * or resolver callback (the Dirgha ID UN2 seam).
 *
 * The same verifier reads legacy receipt dialects (embedded-key lab records,
 * evidence-map records and hash-chained core run records) so existing artifacts
 * stay verifiable without rewriting history. The strict `ingest` profile
 * accepts only Ed25519 receipts whose `key_id` resolves to an active key.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  canonicalizeJcs,
  decodeBase64Strict,
  encodeBase64,
  isRecord,
  payloadSha256,
  sha256Hex,
  signEd25519,
  verifyEd25519,
  type CryptoKeyInput,
} from "./canonical.js";
import { receiptKindBindingError } from "./kinds.js";
import { recordCanonicalReceipt } from "./record.js";
import {
  receiptFreshnessError,
  normalizeFreshnessPolicy,
  type ReceiptFreshnessPolicy,
} from "./freshness.js";
import {
  ALGORITHM_ED25519,
  BASE64_SIGNATURE_RE,
  CANONICAL_FIELDS,
  HEX64_RE,
  KIND_RE,
  RECEIPT_SCHEMA,
  type CanonicalReceipt,
  type ReceiptFormat,
  type ReceiptVerification,
  type TrustLevel,
  type VerificationState,
} from "./schema.js";
import {
  INVALID_CLOCK,
  INVALID_KEY_TIMESTAMP,
  KEY_NOT_YET_VALID,
  KEY_REVOKED,
  clockMicros,
  keyClockError,
  normalizeKeyResolver,
  type ReceiptKeyRecord,
  type ReceiptKeyResolverInput,
} from "./trust-store.js";

export const FORMAT_CANONICAL = "canonical" as const;
export const FORMAT_LABS = "labs" as const;
export const FORMAT_CONTEXTDESK = "contextdesk" as const;
export const FORMAT_CORE = "core" as const;
export const FORMAT_UNKNOWN = "unknown" as const;

export const PROFILE_DEFAULT = "default" as const;
export const PROFILE_INGEST = "ingest" as const;

export const SCHEME_ED25519 = "ed25519-v1" as const;
export const SCHEME_HMAC = "hmac-sha256-dev" as const;
export const SCHEME_UNSIGNED = "unsigned-dev" as const;

export type VerifyProfile = typeof PROFILE_DEFAULT | typeof PROFILE_INGEST;

export interface SignReceiptOptions {
  keyId: string;
  kind: string;
  nonce?: string;
  issuedAt?: string;
}

export interface SignatureVerifierInput {
  keyId: string;
  message: Uint8Array;
  signature: Uint8Array;
}

export type SignatureVerifier = (input: SignatureVerifierInput) => boolean;

export interface ReceiptVerifyOptions {
  /** Trust-store / Dirgha ID UN2 resolver callback. */
  keyResolver?: ReceiptKeyResolverInput | null;
  /** Pinned Ed25519 public key (PEM, raw 32 bytes, base64 or KeyObject). */
  publicKey?: CryptoKeyInput;
  /** Expected key id, checked against the receipt's key_id. */
  keyId?: string;
  profile?: VerifyProfile;
  expected?: Record<string, unknown>;
  allowUnsigned?: boolean;
  hmacKey?: string | Uint8Array;
  trustEmbeddedKey?: boolean;
  replayGuard?: ReplayGuard;
  signatureVerifier?: SignatureVerifier;
  /**
   * Verification clock for key validity and receipt freshness (`Date`, or an
   * RFC 3339 string). Defaults to the current time; tests inject a fixed clock.
   */
  now?: Date | string;
  /**
   * Maximum accepted age of a canonical receipt's `issued_at`, in whole
   * seconds. Unset (the default) keeps the historical behaviour: no age check.
   * Configuring it is required for replay / freshness protection. When set,
   * an older receipt fails closed with `receipt_expired` and a receipt more
   * than `futureSkewSeconds` ahead of the clock fails with
   * `receipt_not_yet_valid`. Non-canonical formats fail closed with
   * `freshness_not_supported` rather than silently skipping the check.
   */
  maxAgeSeconds?: number;
  /** Allowed lead of `issued_at` over the clock, in whole seconds (default `0`). */
  futureSkewSeconds?: number;
}

export interface SignatureTrustOptions {
  keyResolver?: ReceiptKeyResolverInput | null;
  publicKey?: CryptoKeyInput;
  keyId?: string;
  signatureVerifier?: SignatureVerifier;
  /** Verification clock for key validity; see {@link ReceiptVerifyOptions.now}. */
  now?: Date | string;
}

export interface SignatureTrustResult {
  ok: boolean;
  reason: string;
  keyId?: string;
  trust: TrustLevel;
}

const LABS_RESERVED = new Set(["payload_sha256", "algorithm"]);

function fail(
  format: ReceiptFormat | string,
  reason: string,
  extra: Partial<ReceiptVerification> = {},
): ReceiptVerification {
  return {
    ok: false,
    reason,
    format,
    trust: "untrusted",
    state: "failed",
    ...extra,
  };
}

function okResult(
  format: ReceiptFormat | string,
  fields: {
    kind?: string;
    keyId?: string;
    algorithm?: string;
    trust?: TrustLevel;
    payload?: Record<string, unknown>;
    receiptSha256?: string;
    state?: VerificationState;
    legacyUnchecked?: boolean;
    reason?: string;
  } = {},
): ReceiptVerification {
  const result: ReceiptVerification = {
    ok: true,
    reason: fields.reason ?? "ok",
    format,
    trust: fields.trust ?? "ed25519-verified",
    state: fields.state ?? "verified",
  };
  if (fields.kind !== undefined) result.kind = fields.kind;
  if (fields.keyId !== undefined) result.key_id = fields.keyId;
  if (fields.algorithm !== undefined) result.algorithm = fields.algorithm;
  if (fields.payload !== undefined) result.payload = fields.payload;
  if (fields.receiptSha256 !== undefined) result.receipt_sha256 = fields.receiptSha256;
  if (fields.legacyUnchecked !== undefined) result.legacy_unchecked = fields.legacyUnchecked;
  return result;
}

/** In-memory replay guard keyed by receipt token. */
export class ReplayGuard {
  private readonly seen = new Set<string>();

  constructor(seen: Iterable<string> = []) {
    for (const token of seen) this.seen.add(String(token));
  }

  hasSeen(token: string): boolean {
    return this.seen.has(token);
  }

  /** Record a token; returns false when it was already seen. */
  record(token: string): boolean {
    if (this.seen.has(token)) return false;
    this.seen.add(token);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}

/** Emit a canonical `dirgha.receipt/v1` receipt. */
export function signReceipt(
  payload: Record<string, unknown>,
  privateKey: CryptoKeyInput,
  options: SignReceiptOptions,
): CanonicalReceipt {
  if (!isRecord(payload)) throw new TypeError("payload must be an object");
  if (typeof options.keyId !== "string" || options.keyId.trim().length === 0) {
    throw new Error("keyId must be a non-empty string");
  }
  if (typeof options.kind !== "string" || !KIND_RE.test(options.kind)) {
    throw new Error("kind must match ^[a-z][a-z0-9._-]*$");
  }
  const nonce = options.nonce ?? randomBytes(16).toString("hex");
  if (typeof nonce !== "string" || nonce.length < 16) {
    throw new Error("nonce must be a string of at least 16 characters");
  }
  const issuedAt = options.issuedAt ?? new Date().toISOString();
  if (typeof issuedAt !== "string" || issuedAt.length === 0) {
    throw new Error("issuedAt must be a non-empty string");
  }
  const body = { ...payload };
  const unsigned = {
    schema: RECEIPT_SCHEMA,
    kind: options.kind,
    key_id: options.keyId,
    algorithm: ALGORITHM_ED25519,
    payload: body,
    payload_sha256: payloadSha256(body),
    issued_at: issuedAt,
    nonce,
  };
  const signature = encodeBase64(
    signEd25519(Buffer.from(canonicalizeJcs(unsigned), "utf8"), privateKey),
  );
  const receipt: CanonicalReceipt = { ...unsigned, signature };
  recordCanonicalReceipt(receipt, privateKey);
  return receipt;
}

export const emitReceipt = signReceipt;

/** Structural format classification; ambiguous shapes are `unknown`. */
export function detectFormat(receipt: unknown): ReceiptFormat {
  if (!isRecord(receipt)) return "unknown";
  if ("schema" in receipt) {
    if (receipt.schema !== RECEIPT_SCHEMA) return "unknown";
    const legacyOverlap =
      "scheme" in receipt || "head_hash" in receipt || "public_key" in receipt;
    return legacyOverlap ? "unknown" : "canonical";
  }
  const isLabs =
    "payload" in receipt &&
    "signature" in receipt &&
    "public_key" in receipt &&
    isRecord(receipt.payload);
  const isCore =
    "scheme" in receipt && "head_hash" in receipt && "signature" in receipt;
  if (isLabs && isCore) return "unknown";
  if (isLabs) {
    const payload = receipt.payload as Record<string, unknown>;
    if (!("payload_sha256" in payload) && "evidence_map_sha256" in payload) {
      return "contextdesk";
    }
    return "labs";
  }
  if (isCore) return "core";
  return "unknown";
}

function recordKeyStatus(entry: ReceiptKeyRecord): "active" | "revoked" {
  return entry.status === "revoked" ? "revoked" : "active";
}

function keyRecordPublicKey(entry: ReceiptKeyRecord): CryptoKeyInput {
  return entry.publicKey;
}

/** Injected clock in microseconds, or `null` when the caller supplied garbage. */
function clockFor(options: { now?: Date | string }): number | null {
  return clockMicros(options.now ?? new Date());
}

/**
 * Key clock policy shared by every resolver path: status is authoritative,
 * then `revoked_at`, then `not_before`. Returns a named reason or `null`.
 */
function keyClockFailure(
  entry: ReceiptKeyRecord,
  nowMicros: number,
): { reason: string; keyId: string } | null {
  const reason = keyClockError(entry, nowMicros);
  return reason === null ? null : { reason, keyId: entry.keyId };
}

/**
 * Resolve a key id and verify an Ed25519 signature. Shared by receipts and
 * checkpoints so both enforce the same key-id, revocation and callback rules.
 */
export function verifyEd25519WithTrust(
  message: Uint8Array,
  signature: Uint8Array,
  receiptKeyId: string | null,
  options: SignatureTrustOptions,
  config: { allowPinnedKey?: boolean; requireKeyId?: boolean } = {},
): SignatureTrustResult {
  const allowPinnedKey = config.allowPinnedKey ?? true;
  if (
    receiptKeyId !== null &&
    options.keyId !== undefined &&
    options.keyId !== receiptKeyId
  ) {
    return {
      ok: false,
      reason: "key_id_mismatch",
      keyId: receiptKeyId,
      trust: "untrusted",
    };
  }
  if (signature.length !== 64) {
    return {
      ok: false,
      reason: "signature_invalid",
      ...(receiptKeyId !== null ? { keyId: receiptKeyId } : {}),
      trust: "untrusted",
    };
  }
  const resolver = normalizeKeyResolver(options.keyResolver);
  if (resolver) {
    if (receiptKeyId === null) {
      return { ok: false, reason: "unknown_key_id", trust: "untrusted" };
    }
    const entry = resolver(receiptKeyId);
    if (!entry) {
      return {
        ok: false,
        reason: "unknown_key_id",
        keyId: receiptKeyId,
        trust: "untrusted",
      };
    }
    if (recordKeyStatus(entry) === "revoked") {
      return {
        ok: false,
        reason: KEY_REVOKED,
        keyId: entry.keyId,
        trust: "untrusted",
      };
    }
    const nowMicros = clockFor(options);
    if (nowMicros === null) {
      return {
        ok: false,
        reason: INVALID_CLOCK,
        keyId: entry.keyId,
        trust: "untrusted",
      };
    }
    const clockFailure = keyClockFailure(entry, nowMicros);
    if (clockFailure !== null) {
      return {
        ok: false,
        reason: clockFailure.reason,
        keyId: clockFailure.keyId,
        trust: "untrusted",
      };
    }
    if (entry.algorithm !== undefined && entry.algorithm !== ALGORITHM_ED25519) {
      return {
        ok: false,
        reason: "unsupported_algorithm",
        keyId: entry.keyId,
        trust: "untrusted",
      };
    }
    let valid: boolean;
    if (options.signatureVerifier) {
      valid = options.signatureVerifier({
        keyId: entry.keyId,
        message,
        signature,
      });
    } else {
      try {
        valid = verifyEd25519(message, signature, keyRecordPublicKey(entry));
      } catch {
        return {
          ok: false,
          reason: "unknown_key_id",
          keyId: receiptKeyId,
          trust: "untrusted",
        };
      }
    }
    return valid
      ? {
          ok: true,
          reason: "ok",
          keyId: entry.keyId,
          trust: "ed25519-verified",
        }
      : {
          ok: false,
          reason: "signature_invalid",
          keyId: entry.keyId,
          trust: "untrusted",
        };
  }
  if (options.signatureVerifier) {
    const keyId = receiptKeyId ?? options.keyId ?? "";
    const valid = options.signatureVerifier({ keyId, message, signature });
    return valid
      ? {
          ok: true,
          reason: "ok",
          ...(keyId ? { keyId } : {}),
          trust: "ed25519-verified",
        }
      : {
          ok: false,
          reason: "signature_invalid",
          ...(keyId ? { keyId } : {}),
          trust: "untrusted",
        };
  }
  if (allowPinnedKey && options.publicKey !== undefined) {
    let valid: boolean;
    try {
      valid = verifyEd25519(message, signature, options.publicKey);
    } catch {
      return {
        ok: false,
        reason: "public_key_invalid",
        ...(receiptKeyId !== null ? { keyId: receiptKeyId } : {}),
        trust: "untrusted",
      };
    }
    return valid
      ? {
          ok: true,
          reason: "ok",
          ...(receiptKeyId !== null ? { keyId: receiptKeyId } : {}),
          trust: "ed25519-verified",
        }
      : {
          ok: false,
          reason: "signature_invalid",
          ...(receiptKeyId !== null ? { keyId: receiptKeyId } : {}),
          trust: "untrusted",
        };
  }
  return {
    ok: false,
    reason: "trust_store_required",
    ...(receiptKeyId !== null ? { keyId: receiptKeyId } : {}),
    trust: "untrusted",
  };
}

function verifyCanonical(
  receipt: Record<string, unknown>,
  options: ReceiptVerifyOptions,
  freshness: ReceiptFreshnessPolicy | null,
): ReceiptVerification {
  const keys = Object.keys(receipt);
  if (
    keys.length !== CANONICAL_FIELDS.length ||
    CANONICAL_FIELDS.some((field) => !(field in receipt))
  ) {
    return fail(FORMAT_CANONICAL, "malformed_receipt");
  }
  if (receipt.algorithm !== ALGORITHM_ED25519) {
    return fail(FORMAT_CANONICAL, "unsupported_algorithm");
  }
  for (const field of ["kind", "key_id", "issued_at", "nonce", "signature"]) {
    if (typeof receipt[field] !== "string" || (receipt[field] as string).length === 0) {
      return fail(FORMAT_CANONICAL, "malformed_receipt");
    }
  }
  // `kind` is open by design, but the envelope still bounds its syntax
  // (`^[a-z][a-z0-9._-]*$`). Without this check a hand-built receipt whose
  // kind violates the documented pattern would verify as `ok`, which is a
  // fail-open relative to `dirgha.receipt/v1`.
  if (!KIND_RE.test(receipt.kind as string)) {
    return fail(FORMAT_CANONICAL, "malformed_receipt");
  }
  if (!isRecord(receipt.payload)) {
    return fail(FORMAT_CANONICAL, "malformed_receipt");
  }
  const storedHash = receipt.payload_sha256;
  if (typeof storedHash !== "string" || !HEX64_RE.test(storedHash)) {
    return fail(FORMAT_CANONICAL, "malformed_receipt");
  }
  const payload = { ...receipt.payload };
  if (payloadSha256(payload) !== storedHash) {
    return fail(FORMAT_CANONICAL, "payload_hash_mismatch");
  }
  const signatureText = receipt.signature as string;
  const signature = decodeBase64Strict(signatureText);
  if (
    signature === null ||
    signature.length !== 64 ||
    !BASE64_SIGNATURE_RE.test(signatureText)
  ) {
    return fail(FORMAT_CANONICAL, "signature_invalid");
  }
  const receiptKeyId = receipt.key_id as string;
  if (options.keyId !== undefined && options.keyId !== receiptKeyId) {
    return fail(FORMAT_CANONICAL, "key_id_mismatch", { key_id: receiptKeyId });
  }
  const body = { ...receipt } as Record<string, unknown>;
  delete body.signature;
  const trust = verifyEd25519WithTrust(
    Buffer.from(canonicalizeJcs(body), "utf8"),
    signature,
    receiptKeyId,
    {
      ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
      ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
      ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options.signatureVerifier !== undefined
        ? { signatureVerifier: options.signatureVerifier }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  );
  if (!trust.ok) {
    return fail(FORMAT_CANONICAL, trust.reason, {
      ...(trust.keyId !== undefined ? { key_id: trust.keyId } : { key_id: receiptKeyId }),
      ...(trust.reason === "unsupported_algorithm"
        ? { algorithm: String(receipt.algorithm) }
        : {}),
    });
  }
  const kind = receipt.kind as string;
  const kindError = receiptKindBindingError(kind, payload);
  if (kindError !== null) {
    return fail(FORMAT_CANONICAL, kindError, {
      kind,
      key_id: trust.keyId ?? receiptKeyId,
      algorithm: ALGORITHM_ED25519,
    });
  }
  if (freshness !== null) {
    const nowMicros = clockFor(options);
    if (nowMicros === null) {
      return fail(FORMAT_CANONICAL, INVALID_CLOCK, {
        kind,
        key_id: trust.keyId ?? receiptKeyId,
      });
    }
    const freshnessReason = receiptFreshnessError(
      receipt.issued_at as string,
      nowMicros,
      freshness,
    );
    if (freshnessReason !== null) {
      return fail(FORMAT_CANONICAL, freshnessReason, {
        kind,
        key_id: trust.keyId ?? receiptKeyId,
        algorithm: ALGORITHM_ED25519,
      });
    }
  }
  return okResult(FORMAT_CANONICAL, {
    kind,
    keyId: trust.keyId ?? receiptKeyId,
    algorithm: ALGORITHM_ED25519,
    trust: trust.trust,
    payload,
    receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
  });
}

function labsHashBindingOk(payload: Record<string, unknown>): boolean {
  const stored = payload.payload_sha256;
  if (typeof stored !== "string" || !HEX64_RE.test(stored)) return false;
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!LABS_RESERVED.has(key)) body[key] = value;
  }
  return payloadSha256(body) === stored;
}

function resolveEmbeddedKeyTrust(
  format: "labs" | "contextdesk",
  embeddedRaw: Buffer,
  options: ReceiptVerifyOptions,
): { key: CryptoKeyInput | null; keyId?: string; failure?: ReceiptVerification } {
  const resolver = normalizeKeyResolver(options.keyResolver);
  if (resolver) {
    if (!resolver.findByPublicKey) {
      return { key: null, failure: fail(format, "untrusted_key") };
    }
    const entry = resolver.findByPublicKey(embeddedRaw);
    if (!entry) return { key: null, failure: fail(format, "untrusted_key") };
    if (recordKeyStatus(entry) === "revoked") {
      return {
        key: null,
        failure: fail(format, KEY_REVOKED, { key_id: entry.keyId }),
      };
    }
    const nowMicros = clockFor(options);
    if (nowMicros === null) {
      return { key: null, failure: fail(format, INVALID_CLOCK, { key_id: entry.keyId }) };
    }
    const clockFailure = keyClockFailure(entry, nowMicros);
    if (clockFailure !== null) {
      return {
        key: null,
        failure: fail(format, clockFailure.reason, { key_id: clockFailure.keyId }),
      };
    }
    if (options.keyId !== undefined && options.keyId !== entry.keyId) {
      return {
        key: null,
        failure: fail(format, "key_id_mismatch", { key_id: entry.keyId }),
      };
    }
    return { key: entry.publicKey, keyId: entry.keyId };
  }
  if (options.publicKey !== undefined) {
    return { key: options.publicKey, ...(options.keyId ? { keyId: options.keyId } : {}) };
  }
  if (options.trustEmbeddedKey) {
    return { key: embeddedRaw, ...(options.keyId ? { keyId: options.keyId } : {}) };
  }
  return { key: null, failure: fail(format, "trust_store_required") };
}

function verifyLabsLike(
  receipt: Record<string, unknown>,
  format: "labs" | "contextdesk",
  options: ReceiptVerifyOptions,
): ReceiptVerification {
  const failedReason =
    format === "labs" ? "labs_verification_failed" : "contextdesk_verification_failed";
  const payload = receipt.payload;
  if (!isRecord(payload)) return fail(format, failedReason);
  if (receipt.algorithm !== undefined && receipt.algorithm !== ALGORITHM_ED25519) {
    return fail(format, failedReason);
  }
  if (payload.algorithm !== undefined && payload.algorithm !== ALGORITHM_ED25519) {
    return fail(format, failedReason);
  }
  if (format === "labs" && !labsHashBindingOk(payload)) {
    return fail(format, failedReason);
  }
  const signature = decodeBase64Strict(receipt.signature);
  const embeddedRaw = decodeBase64Strict(receipt.public_key);
  if (
    signature === null ||
    embeddedRaw === null ||
    signature.length !== 64 ||
    embeddedRaw.length !== 32
  ) {
    return fail(format, failedReason);
  }
  const resolved = resolveEmbeddedKeyTrust(format, embeddedRaw, options);
  if (resolved.failure) return resolved.failure;
  const keyId = resolved.keyId;
  let valid: boolean;
  if (options.signatureVerifier) {
    valid = options.signatureVerifier({
      keyId: keyId ?? "",
      message: Buffer.from(canonicalizeJcs(payload), "utf8"),
      signature,
    });
  } else {
    try {
      valid = verifyEd25519(
        Buffer.from(canonicalizeJcs(payload), "utf8"),
        signature,
        resolved.key as CryptoKeyInput,
      );
    } catch {
      valid = false;
    }
  }
  if (!valid) return fail(format, failedReason);
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "algorithm") continue;
    if (format === "labs" && key === "payload_sha256") continue;
    body[key] = value;
  }
  return okResult(format, {
    ...(keyId !== undefined ? { keyId } : {}),
    algorithm: ALGORITHM_ED25519,
    trust: "ed25519-verified",
    payload: body,
    receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
  });
}

function corePayload(receipt: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of [
    "task_id",
    "manifest_sha256",
    "head_hash",
    "last_seq",
    "scheme",
    "issued_at",
  ]) {
    if (field in receipt) out[field] = receipt[field];
  }
  return out;
}

function coreSignatureHex(receipt: Record<string, unknown>): string | null {
  const headHash = receipt.head_hash;
  const sig = receipt.signature;
  if (typeof headHash !== "string" || headHash.length === 0) return null;
  if (typeof sig !== "string" || sig.length === 0) return null;
  if (!/^[0-9a-fA-F]+$/.test(sig) || sig.length % 2 !== 0) return null;
  return sig;
}

function verifyCoreEd25519(
  receipt: Record<string, unknown>,
  options: ReceiptVerifyOptions,
  allowPinnedKey: boolean,
): ReceiptVerification {
  const sigHex = coreSignatureHex(receipt);
  if (sigHex === null) return fail(FORMAT_CORE, "malformed_core_receipt");
  const signature = Buffer.from(sigHex, "hex");
  if (signature.length !== 64) {
    return fail(FORMAT_CORE, "core_signature_invalid");
  }
  const headHash = receipt.head_hash as string;
  const message = Buffer.from(headHash, "utf8");
  const resolver = normalizeKeyResolver(options.keyResolver);

  const verifyWithEntry = (entry: ReceiptKeyRecord): boolean => {
    if (options.signatureVerifier) {
      return options.signatureVerifier({
        keyId: entry.keyId,
        message,
        signature,
      });
    }
    try {
      return verifyEd25519(message, signature, entry.publicKey);
    } catch {
      return false;
    }
  };

  if (resolver) {
    const nowMicros = clockFor(options);
    if (nowMicros === null) return fail(FORMAT_CORE, INVALID_CLOCK);
    if (options.keyId !== undefined) {
      const entry = resolver(options.keyId);
      if (!entry) return fail(FORMAT_CORE, "unknown_key_id");
      if (recordKeyStatus(entry) === "revoked") {
        return fail(FORMAT_CORE, KEY_REVOKED, { key_id: entry.keyId });
      }
      const clockFailure = keyClockFailure(entry, nowMicros);
      if (clockFailure !== null) {
        return fail(FORMAT_CORE, clockFailure.reason, { key_id: clockFailure.keyId });
      }
      if (!verifyWithEntry(entry)) return fail(FORMAT_CORE, "core_signature_invalid");
      return okResult(FORMAT_CORE, {
        keyId: entry.keyId,
        algorithm: ALGORITHM_ED25519,
        trust: "ed25519-verified",
        payload: corePayload(receipt),
        receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
      });
    }
    if (!resolver.list) {
      if (options.signatureVerifier) {
        const valid = options.signatureVerifier({
          keyId: options.keyId ?? "",
          message,
          signature,
        });
        if (valid) {
          return okResult(FORMAT_CORE, {
            ...(options.keyId ? { keyId: options.keyId } : {}),
            algorithm: ALGORITHM_ED25519,
            trust: "ed25519-verified",
            payload: corePayload(receipt),
            receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
          });
        }
        return fail(FORMAT_CORE, "core_signature_invalid");
      }
      return fail(FORMAT_CORE, "core_signature_invalid");
    }
    const entries = resolver.list();
    const clockClass = (
      entry: ReceiptKeyRecord,
    ): "active" | "revoked" | "not_yet_valid" | "invalid_timestamp" => {
      if (recordKeyStatus(entry) === "revoked") return "revoked";
      const reason = keyClockError(entry, nowMicros);
      if (reason === KEY_REVOKED) return "revoked";
      if (reason === KEY_NOT_YET_VALID) return "not_yet_valid";
      if (reason === INVALID_KEY_TIMESTAMP) return "invalid_timestamp";
      return "active";
    };
    for (const entry of entries) {
      if (clockClass(entry) !== "active") continue;
      if (verifyWithEntry(entry)) {
        return okResult(FORMAT_CORE, {
          keyId: entry.keyId,
          algorithm: ALGORITHM_ED25519,
          trust: "ed25519-verified",
          payload: corePayload(receipt),
          receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
        });
      }
    }
    for (const entry of entries) {
      if (clockClass(entry) !== "revoked") continue;
      if (verifyWithEntry(entry)) {
        return fail(FORMAT_CORE, KEY_REVOKED, { key_id: entry.keyId });
      }
    }
    for (const entry of entries) {
      const state = clockClass(entry);
      if (state !== "not_yet_valid" && state !== "invalid_timestamp") continue;
      if (verifyWithEntry(entry)) {
        const reason = state === "not_yet_valid" ? KEY_NOT_YET_VALID : INVALID_KEY_TIMESTAMP;
        return fail(FORMAT_CORE, reason, { key_id: entry.keyId });
      }
    }
    return fail(FORMAT_CORE, "core_signature_invalid");
  }

  if (!allowPinnedKey) return fail(FORMAT_CORE, "core_public_key_missing");
  if (options.publicKey === undefined) {
    return fail(FORMAT_CORE, "core_public_key_missing");
  }
  let valid: boolean;
  try {
    valid = options.signatureVerifier
      ? options.signatureVerifier({
          keyId: options.keyId ?? "",
          message,
          signature,
        })
      : verifyEd25519(message, signature, options.publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return fail(FORMAT_CORE, "core_signature_invalid");
  return okResult(FORMAT_CORE, {
    ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
    algorithm: ALGORITHM_ED25519,
    trust: "ed25519-verified",
    payload: corePayload(receipt),
    receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
  });
}

function verifyCoreHmac(
  receipt: Record<string, unknown>,
  hmacKey: string | Uint8Array | undefined,
): ReceiptVerification {
  if (hmacKey === undefined) return fail(FORMAT_CORE, "core_hmac_key_missing");
  const sigHex = coreSignatureHex(receipt);
  if (sigHex === null) return fail(FORMAT_CORE, "malformed_core_receipt");
  const headHash = receipt.head_hash as string;
  const keyBytes = typeof hmacKey === "string" ? Buffer.from(hmacKey, "utf8") : Buffer.from(hmacKey);
  const expected = createHmac("sha256", keyBytes).update(headHash, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(sigHex.toLowerCase(), "utf8");
  const valid =
    expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  if (!valid) return fail(FORMAT_CORE, "core_signature_invalid");
  return okResult(FORMAT_CORE, {
    algorithm: "HMAC-SHA256",
    trust: "hmac-verified",
    payload: corePayload(receipt),
    receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
  });
}

function verifyCore(
  receipt: Record<string, unknown>,
  options: ReceiptVerifyOptions,
  profile: VerifyProfile,
): ReceiptVerification {
  const scheme = receipt.scheme;
  if (profile === PROFILE_INGEST) {
    if (scheme === SCHEME_HMAC) return fail(FORMAT_CORE, "hmac_not_allowed");
    if (scheme === SCHEME_UNSIGNED) return fail(FORMAT_CORE, "chain_only_not_allowed");
    if (scheme !== SCHEME_ED25519) return fail(FORMAT_CORE, "unsupported_scheme");
    return verifyCoreEd25519(receipt, options, false);
  }
  if (scheme === SCHEME_UNSIGNED) {
    if (!options.allowUnsigned) return fail(FORMAT_CORE, "unsigned_dev_not_trusted");
    const headHash = receipt.head_hash;
    const signature = receipt.signature;
    if (
      typeof headHash !== "string" ||
      headHash.length === 0 ||
      !(signature === null || signature === undefined || signature === "")
    ) {
      return fail(FORMAT_CORE, "malformed_core_receipt");
    }
    return okResult(FORMAT_CORE, {
      reason: "unsigned_allowed",
      trust: "chain-only",
      state: "legacy-unchecked",
      legacyUnchecked: true,
      payload: corePayload(receipt),
      receiptSha256: sha256Hex(canonicalizeJcs(receipt)),
    });
  }
  if (scheme === SCHEME_ED25519) {
    return verifyCoreEd25519(receipt, options, true);
  }
  if (scheme === SCHEME_HMAC) {
    return verifyCoreHmac(receipt, options.hmacKey);
  }
  return fail(FORMAT_CORE, "unsupported_scheme");
}

function replayToken(format: ReceiptFormat, receipt: Record<string, unknown>): string {
  if (format === FORMAT_CANONICAL) return `nonce:${String(receipt.nonce)}`;
  if (format === FORMAT_CORE) {
    return `core:${String(receipt.head_hash)}:${String(receipt.signature)}`;
  }
  return `receipt:${sha256Hex(canonicalizeJcs(receipt))}`;
}

function payloadMatches(payload: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  for (const [name, value] of Object.entries(expected)) {
    if (!(name in payload)) return false;
    try {
      if (canonicalizeJcs(payload[name]) !== canonicalizeJcs(value)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Verify any supported receipt dialect offline. Never throws on malformed
 * input; failures return `ok: false` with a named reason.
 */
export function verifyReceipt(
  receipt: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  const profile = options.profile ?? PROFILE_DEFAULT;
  if (profile !== PROFILE_DEFAULT && profile !== PROFILE_INGEST) {
    return fail(FORMAT_UNKNOWN, "invalid_profile");
  }
  if (profile === PROFILE_INGEST) {
    if (normalizeKeyResolver(options.keyResolver) === null) {
      return fail(detectFormat(receipt), "trust_store_required");
    }
    options = {
      keyResolver: options.keyResolver,
      profile: PROFILE_INGEST,
      ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options.expected !== undefined ? { expected: options.expected } : {}),
      ...(options.replayGuard !== undefined ? { replayGuard: options.replayGuard } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxAgeSeconds !== undefined ? { maxAgeSeconds: options.maxAgeSeconds } : {}),
      ...(options.futureSkewSeconds !== undefined
        ? { futureSkewSeconds: options.futureSkewSeconds }
        : {}),
    };
  }
  const freshnessPolicy = normalizeFreshnessPolicy(options);
  if (!freshnessPolicy.ok) {
    return fail(detectFormat(receipt), freshnessPolicy.reason);
  }
  const format = detectFormat(receipt);
  if (freshnessPolicy.policy !== null && format !== FORMAT_CANONICAL) {
    return fail(format, "freshness_not_supported");
  }
  if (format === FORMAT_UNKNOWN) {
    if (isRecord(receipt) && "schema" in receipt && receipt.schema !== RECEIPT_SCHEMA) {
      return fail(FORMAT_UNKNOWN, "unsupported_schema");
    }
    return fail(FORMAT_UNKNOWN, "unknown_format");
  }
  if (!isRecord(receipt)) return fail(format, "unknown_format");

  let result: ReceiptVerification;
  try {
    if (format === FORMAT_CANONICAL) {
      result = verifyCanonical(receipt, options, freshnessPolicy.policy);
    } else if (format === FORMAT_LABS) {
      result = verifyLabsLike(receipt, "labs", options);
    } else if (format === FORMAT_CONTEXTDESK) {
      result = verifyLabsLike(receipt, "contextdesk", options);
    } else {
      result = verifyCore(receipt, options, profile);
    }
  } catch {
    result = fail(format, "malformed_receipt");
  }
  if (!result.ok) return result;

  if (options.expected !== undefined) {
    if (!isRecord(options.expected)) {
      return fail(format, "malformed_expected");
    }
    if (!payloadMatches(result.payload ?? {}, options.expected)) {
      return { ...result, ok: false, reason: "expected_mismatch", state: "failed" };
    }
  }
  if (options.replayGuard) {
    const token = replayToken(format, receipt);
    if (!options.replayGuard.record(token)) {
      return { ...result, ok: false, reason: "replay_detected", state: "failed" };
    }
  }
  return result;
}

/** Strict ingest profile: Ed25519 + active trusted key; no HMAC/unsigned. */
export function verifyForIngest(
  receipt: unknown,
  keyResolver: ReceiptKeyResolverInput | null | undefined,
  options: Omit<ReceiptVerifyOptions, "profile" | "keyResolver"> = {},
): ReceiptVerification {
  if (!keyResolver) {
    return fail(detectFormat(receipt), "trust_store_required");
  }
  return verifyReceipt(receipt, {
    ...options,
    keyResolver,
    profile: PROFILE_INGEST,
  });
}

/** Verify a canonical receipt's shape without resolving a key (no trust claim). */
export function verifyCanonicalShape(receipt: unknown): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(receipt)) return { ok: false, errors: ["receipt must be an object"] };
  const keys = Object.keys(receipt);
  if (
    keys.length !== CANONICAL_FIELDS.length ||
    CANONICAL_FIELDS.some((field) => !(field in receipt))
  ) {
    errors.push("receipt must contain exactly the canonical fields");
  }
  if (receipt.schema !== RECEIPT_SCHEMA) errors.push("unsupported receipt schema");
  if (typeof receipt.kind !== "string" || !KIND_RE.test(receipt.kind)) {
    errors.push("invalid kind");
  }
  if (receipt.algorithm !== ALGORITHM_ED25519) errors.push("unsupported algorithm");
  if (typeof receipt.key_id !== "string" || receipt.key_id.trim().length === 0) {
    errors.push("invalid key_id");
  }
  if (!isRecord(receipt.payload)) errors.push("invalid payload");
  if (typeof receipt.payload_sha256 !== "string" || !HEX64_RE.test(receipt.payload_sha256)) {
    errors.push("invalid payload_sha256");
  } else if (isRecord(receipt.payload) && payloadSha256(receipt.payload) !== receipt.payload_sha256) {
    errors.push("payload_hash_mismatch");
  }
  if (typeof receipt.issued_at !== "string" || receipt.issued_at.length === 0) {
    errors.push("invalid issued_at");
  }
  if (typeof receipt.nonce !== "string" || receipt.nonce.length < 16) {
    errors.push("invalid nonce");
  }
  if (
    typeof receipt.signature !== "string" ||
    !BASE64_SIGNATURE_RE.test(receipt.signature) ||
    decodeBase64Strict(receipt.signature)?.length !== 64
  ) {
    errors.push("invalid signature");
  }
  return { ok: errors.length === 0, errors };
}

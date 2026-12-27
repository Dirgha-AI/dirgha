/**
 * Trace-Safety G6 — controlled receipt bridge between Savvy signed-v1
 * receipts, Dirgha decision receipts and Abundance order/escrow receipts.
 *
 * A versioned adapter maps one source record into the canonical evidence
 * chain entry format (`dirgha.receipt-chain-entry/v1` wrapping a signed
 * `dirgha.receipt/v1` receipt of kind `evidence.bridge`). The bridge payload
 * preserves the source format and version, the lossless source record, a
 * SHA-256 digest over the canonical source record, the adapter-derived
 * meaning, and the native verification result (originating key id, key
 * fingerprint and state).
 *
 * Native verification is never replaced by the bridge signature: a legacy or
 * unsigned source record stays explicitly `legacy-unchecked` and is never
 * promoted to `verified`. Unknown adapters, adapter versions, source formats
 * and source versions fail closed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPublicKey,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  publicKeyRawBytes,
  toPublicKeyObject,
  type CryptoKeyInput,
} from "../receipts/canonical.js";
import { chainEntryHash, createChainEntry } from "../receipts/chain.js";
import { detectFormat, signReceipt, verifyReceipt } from "../receipts/receipt.js";
import {
  CHAIN_ENTRY_SCHEMA,
  HEX64_RE,
  type CanonicalReceipt,
  type ChainEntry,
} from "../receipts/schema.js";
import { parseTimestampMicros } from "../receipts/trust-store.js";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "./canonical.js";
import {
  DECISION_RECEIPT_SCHEMA,
  verifyReceipt as verifyDecisionReceipt,
} from "./decision-receipt.js";
import {
  LEGAL_CONFORMANCE,
  isRecord,
  parseReleaseTrustStore,
  releaseKeyValidityError,
  type ReleaseTrustKey,
} from "./release-dossier.js";

export const BRIDGE_RECEIPT_KIND = "evidence.bridge" as const;
export const BRIDGE_PAYLOAD_SCHEMA = "evidence.bridge-payload/1" as const;
export const BRIDGE_VERIFICATION_SCHEMA = "evidence.bridge-verification/1" as const;
export const BRIDGE_ADAPTER_VERSION = 1 as const;

export const BRIDGE_SOURCE_FORMATS = [
  "savvy.signed-v1",
  "savvy.legacy-hash-chain",
  "dirgha.decision-receipt",
  "abundance.order-receipt",
] as const;

export type BridgeSourceFormat = (typeof BRIDGE_SOURCE_FORMATS)[number];
export type BridgeNativeState = "verified" | "legacy-unchecked";
export type BridgeEntryState = BridgeNativeState | "failed";

export const SAVVY_TRUST_STORE_SCHEMA = "dirgha.trace-safety-trust-store/v1" as const;
export const ABUNDANCE_ORDER_RECEIPT_SCHEMA = "abundance.order-receipt.v1" as const;

/** Malformed, unsupported or unverifiable bridge input; the CLI maps this to exit 2. */
export class BridgeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeInputError";
  }
}

export interface BridgeAdapterRef {
  id: string;
  version: number;
}

export interface BridgeSourceRef {
  format: string;
  version: string;
  kind: string;
  digest: string;
  record: Record<string, unknown>;
}

export interface BridgeNativeVerification {
  state: BridgeNativeState;
  algorithm: "Ed25519" | null;
  keyId: string | null;
  keyFingerprint: string | null;
  reason: string;
}

export interface BridgePayload {
  schema: typeof BRIDGE_PAYLOAD_SCHEMA;
  adapter: BridgeAdapterRef;
  source: BridgeSourceRef;
  meaning: Record<string, unknown>;
  native: BridgeNativeVerification;
}

export interface BridgeNativeResult {
  state: BridgeEntryState;
  reason: string;
  algorithm: "Ed25519" | null;
  keyId: string | null;
  keyFingerprint: string | null;
}

export interface BridgeSourceTrustStore {
  keys: ReleaseTrustKey[];
}

export interface BridgeSourceOptions {
  /** Source trust store (`evidence.trust-store/1` or `dirgha.trace-safety-trust-store/v1`). */
  sourceTrustStore?: unknown;
  /** Verification clock for key validity; defaults to the current time. */
  now?: string | Date;
}

export interface BridgeEmitOptions extends BridgeSourceOptions {
  /** Bridge signing key (PEM, KeyObject or raw 32-byte Ed25519 seed). */
  bridgePrivateKey: CryptoKeyInput;
  bridgeKeyId: string;
  nonce?: string;
  issuedAt?: string;
}

export interface BridgeVerifyOptions {
  /** Bridge trust store (`evidence.trust-store/1`) for canonical bridge receipts. */
  bridgeTrustStore?: unknown;
  /** Pinned bridge public key instead of a trust store. */
  bridgePublicKey?: CryptoKeyInput;
  /** Source trust store for native source verification. */
  sourceTrustStore?: unknown;
  /** Verification clock for key validity; defaults to the current time. */
  now?: string | Date;
}

export interface BridgeEntryReport {
  index: number;
  seq: number | null;
  entryHash: string | null;
  adapter: string | null;
  adapterVersion: number | null;
  sourceFormat: string | null;
  sourceVersion: string | null;
  sourceKind: string | null;
  sourceDigest: string | null;
  sourceDigestMatches: boolean;
  nativeState: BridgeNativeState | null;
  state: BridgeEntryState;
  keyId: string | null;
  keyFingerprint: string | null;
  errors: string[];
}

export interface BridgeVerificationReport {
  schema: typeof BRIDGE_VERIFICATION_SCHEMA;
  verified: boolean;
  state: BridgeEntryState;
  entries: BridgeEntryReport[];
  counts: {
    total: number;
    verified: number;
    legacyUnchecked: number;
    failed: number;
  };
  chain: {
    ok: boolean;
    entries: number;
    headHash: string | null;
    errors: string[];
  };
  legal_conformance: typeof LEGAL_CONFORMANCE;
  trustedTime: false;
  errors: string[];
}

const BRIDGE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const SAVVY_SIGNED_V1_FIELDS = ["v", "seq", "prev", "kind", "payload", "hash", "sig"] as const;
const SAVVY_LEGACY_FIELDS = ["seq", "prev", "kind", "payload", "hash"] as const;
const SAVVY_SIG_FIELDS = ["alg", "key_id", "value"] as const;
const SAVVY_FORBIDDEN_KEYS = [
  "screenshot",
  "audio",
  "password",
  "secret",
  "api_key",
  "token",
  "credential",
] as const;
const SAVVY_PREV_RE = /^(GENESIS|[0-9a-f]{64})$/;
const SAVVY_KEY_ID_RE = /^ed25519:[0-9a-f]{64}$/;
const SAVVY_HEX128_RE = /^[0-9a-f]{128}$/;
const SAVVY_DOMAIN = Buffer.from("savvy-receipt-v1\0", "utf8");
const SAVVY_MAX_DEPTH = 8;
const SAVVY_MAX_NODES = 10_000;
const SAVVY_MAX_PAYLOAD_BYTES = 1_048_576;

const DECISION_VALUES = ["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"] as const;
const DECISION_ACTION_DIGEST_RE = /^sha256:[A-Za-z0-9_-]{16,}$/;
const DECISION_FIELD_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const DECISION_SIGNED_FIELDS = [
  "schema",
  "receiptId",
  "actionId",
  "actionDigest",
  "decision",
  "reasonCode",
  "policy",
  "approvals",
  "obligations",
  "evidenceRefs",
  "outcomeRef",
  "issuedAt",
  "issuer",
] as const;

const ABUNDANCE_EXECUTION_STATES = [
  "not-started",
  "in-progress",
  "delivered",
  "verified",
  "changes-requested",
  "disputed",
  "completed",
  "cancelled",
] as const;
const ABUNDANCE_FUNDS_STATES = [
  "unfunded",
  "reserving",
  "reserved",
  "partially-released",
  "release-pending",
  "released",
  "refund-pending",
  "partially-refunded",
  "refunded",
  "funding-failed",
  "unknown",
] as const;
const ABUNDANCE_EXTERNAL_STATES = [
  "not-applicable",
  "pending",
  "confirmed",
  "failed",
  "unknown",
] as const;
const ABUNDANCE_OPERATION_KINDS = ["fund", "release", "refund", "cancel", "dispute", "resolve"] as const;
const ABUNDANCE_OPERATION_STATUSES = ["none", "pending", "succeeded", "failed", "unknown"] as const;
const ABUNDANCE_DELIVERY_STATUSES = ["submitted", "superseded", "rejected", "accepted"] as const;
const ABUNDANCE_APPROVAL_ACTIONS = ["fund", "release", "refund", "cancel", "resolve-dispute"] as const;
const ABUNDANCE_APPROVAL_DECISIONS = ["approve", "reject"] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isDigestRef(value: unknown): value is string {
  return typeof value === "string" && BRIDGE_DIGEST_RE.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && parseTimestampMicros(value) !== null;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function nativeFailed(reason: string): BridgeNativeResult {
  return { state: "failed", reason, algorithm: null, keyId: null, keyFingerprint: null };
}

function clockMicrosOrThrow(now: string | Date | undefined): number {
  const value = now ?? new Date();
  const micros =
    value instanceof Date
      ? Number.isFinite(value.getTime())
        ? Math.trunc(value.getTime()) * 1000
        : null
      : parseTimestampMicros(value);
  if (micros === null) throw new BridgeInputError("invalid verification time");
  return micros;
}

/** `sha256:<hex>` over the RFC 8785 canonical JSON of a source record. */
export function bridgeSourceDigest(record: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs(record))}`;
}

// -- Source trust store ------------------------------------------------------

function checkTrustString(value: unknown, locator: string): string {
  if (!isNonEmptyString(value)) throw new BridgeInputError(`${locator} must be a non-empty string`);
  return value;
}

function parseSavvyTrustStore(data: Record<string, unknown>): ReleaseTrustKey[] {
  for (const key of Object.keys(data)) {
    if (key !== "schema" && key !== "keys" && key !== "description") {
      throw new BridgeInputError(`source trust store.${key} is not allowed`);
    }
  }
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    throw new BridgeInputError("source trust store.keys must be a non-empty array");
  }
  const keys: ReleaseTrustKey[] = [];
  const seenIds = new Set<string>();
  const seenFingerprints = new Set<string>();
  data.keys.forEach((entry, index) => {
    const locator = `source trust store.keys[${index}]`;
    if (!isRecord(entry)) throw new BridgeInputError(`${locator} must be an object`);
    const allowed = new Set([
      "key_id",
      "public_key_pem",
      "status",
      "not_before",
      "revoked_at",
      "issued_by",
      "description",
    ]);
    for (const key of Object.keys(entry)) {
      if (!allowed.has(key)) throw new BridgeInputError(`${locator}.${key} is not allowed`);
    }
    const keyId = checkTrustString(entry.key_id, `${locator}.key_id`);
    if (seenIds.has(keyId)) throw new BridgeInputError(`duplicate trust anchor: ${keyId}`);
    seenIds.add(keyId);
    if (entry.status !== "active" && entry.status !== "revoked") {
      throw new BridgeInputError(`${locator}.status must be active or revoked`);
    }
    const pem = checkTrustString(entry.public_key_pem, `${locator}.public_key_pem`);
    const trimmed = pem.trim();
    if (
      !trimmed.startsWith("-----BEGIN PUBLIC KEY-----") ||
      !trimmed.endsWith("-----END PUBLIC KEY-----")
    ) {
      throw new BridgeInputError(
        `${locator}.public_key_pem must be a public key PEM (BEGIN PUBLIC KEY); private key material is rejected`,
      );
    }
    let fingerprint: string;
    try {
      const keyObject = createPublicKey(pem);
      if (keyObject.type !== "public" || keyObject.asymmetricKeyType !== "ed25519") {
        throw new Error("not an Ed25519 public key");
      }
      fingerprint = publicKeyFingerprint(keyObject);
    } catch (error) {
      throw new BridgeInputError(
        `${locator}.public_key_pem is not a valid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (seenFingerprints.has(fingerprint)) {
      throw new BridgeInputError(`duplicate public key material in trust store: ${keyId}`);
    }
    seenFingerprints.add(fingerprint);
    for (const field of ["not_before", "revoked_at"] as const) {
      const value = entry[field];
      if (value !== undefined && value !== null && !isTimestamp(value)) {
        throw new BridgeInputError(`${locator}.${field} must be an RFC 3339 timestamp`);
      }
    }
    for (const field of ["issued_by", "description"] as const) {
      const value = entry[field];
      if (value !== undefined && value !== null && typeof value !== "string") {
        throw new BridgeInputError(`${locator}.${field} must be a string`);
      }
    }
    keys.push({
      keyId,
      algorithm: "Ed25519",
      publicKeyPem: pem,
      status: entry.status,
      ...(typeof entry.not_before === "string" ? { notBefore: entry.not_before } : {}),
      // The Savvy/trace-safety trust-store format fails closed on
      // `status: "revoked"` unconditionally, even when `revoked_at` is in the
      // future; do not pass `revoked_at` through as historical trust. An
      // active key with a past `revoked_at` still fails via the clock check.
      ...(entry.status === "active" && typeof entry.revoked_at === "string"
        ? { revokedAt: entry.revoked_at }
        : {}),
    });
  });
  return keys;
}

/**
 * Parse a source trust store. Accepts the G1 `evidence.trust-store/1` format
 * (usable for every signed source) and the Savvy/trace-safety
 * `dirgha.trace-safety-trust-store/v1` format.
 */
export function parseBridgeSourceTrustStore(data: unknown): BridgeSourceTrustStore {
  if (!isRecord(data)) throw new BridgeInputError("source trust store must be an object");
  if (data.schema === SAVVY_TRUST_STORE_SCHEMA) {
    return { keys: parseSavvyTrustStore(data) };
  }
  if (data.schema === "evidence.trust-store/1") {
    try {
      const store = parseReleaseTrustStore(data);
      return { keys: store.keys.map((key) => ({ ...key })) };
    } catch (error) {
      throw new BridgeInputError(error instanceof Error ? error.message : String(error));
    }
  }
  throw new BridgeInputError(`unsupported source trust store schema: ${String(data.schema)}`);
}

// -- Savvy signed-v1 and legacy hash-only chain ------------------------------

function savvyPayloadError(payload: unknown): string | null {
  if (!isRecord(payload)) return "receipt payload must be a JSON object";
  let nodes = 0;
  let error: string | null = null;
  const walk = (node: unknown, path: string, depth: number): void => {
    if (error !== null) return;
    if (depth > SAVVY_MAX_DEPTH) {
      error = `receipt payload nesting exceeds ${SAVVY_MAX_DEPTH}`;
      return;
    }
    nodes += 1;
    if (nodes > SAVVY_MAX_NODES) {
      error = `receipt payload exceeds ${SAVVY_MAX_NODES} nodes`;
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1));
      return;
    }
    if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        const child = path ? `${path}.${key}` : key;
        const low = key.toLowerCase();
        if (SAVVY_FORBIDDEN_KEYS.some((bad) => low.includes(bad))) {
          error = `receipt payload key ${JSON.stringify(child)} forbidden (no media/secrets in receipts)`;
          return;
        }
        walk(value, child, depth + 1);
      }
    }
  };
  walk(payload, "", 0);
  if (error !== null) return error;
  try {
    if (Buffer.byteLength(canonicalizeJcs(payload), "utf8") > SAVVY_MAX_PAYLOAD_BYTES) {
      return `receipt payload exceeds ${SAVVY_MAX_PAYLOAD_BYTES} bytes`;
    }
  } catch (err) {
    return `receipt payload is not canonical JSON: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

function validateSavvySignedV1(record: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const key of SAVVY_SIGNED_V1_FIELDS) {
    if (!(key in record)) errors.push(`missing required key '${key}'`);
  }
  for (const key of Object.keys(record)) {
    if (!(SAVVY_SIGNED_V1_FIELDS as readonly string[]).includes(key)) {
      errors.push(`unexpected key '${key}'`);
    }
  }
  if ("v" in record && (typeof record.v !== "number" || !Number.isInteger(record.v) || record.v !== 1)) {
    errors.push(`v must be 1, got ${JSON.stringify(record.v)}`);
  }
  if ("seq" in record && (!isInteger(record.seq) || record.seq < 0)) {
    errors.push(`seq must be an integer >= 0, got ${JSON.stringify(record.seq)}`);
  }
  if ("prev" in record && (typeof record.prev !== "string" || !SAVVY_PREV_RE.test(record.prev))) {
    errors.push(`prev must be 'GENESIS' or 64 lowercase hex chars, got ${JSON.stringify(record.prev)}`);
  }
  if ("kind" in record && (typeof record.kind !== "string" || record.kind.length === 0)) {
    errors.push(`kind must be a non-empty string, got ${JSON.stringify(record.kind)}`);
  }
  if ("payload" in record) {
    const payloadError = savvyPayloadError(record.payload);
    if (payloadError !== null) errors.push(payloadError);
  }
  if ("hash" in record && (typeof record.hash !== "string" || !HEX64_RE.test(record.hash))) {
    errors.push(`hash must be 64 lowercase hex chars, got ${JSON.stringify(record.hash)}`);
  }
  if ("sig" in record) {
    const sig = record.sig;
    if (!isRecord(sig)) {
      errors.push("sig must be an object");
    } else {
      for (const key of SAVVY_SIG_FIELDS) {
        if (!(key in sig)) errors.push(`sig missing required key '${key}'`);
      }
      for (const key of Object.keys(sig)) {
        if (!(SAVVY_SIG_FIELDS as readonly string[]).includes(key)) {
          errors.push(`sig unexpected key '${key}'`);
        }
      }
      if ("alg" in sig && sig.alg !== "Ed25519") {
        errors.push(`sig.alg must be 'Ed25519', got ${JSON.stringify(sig.alg)}`);
      }
      if ("key_id" in sig && (typeof sig.key_id !== "string" || !SAVVY_KEY_ID_RE.test(sig.key_id))) {
        errors.push(`sig.key_id malformed: ${JSON.stringify(sig.key_id)}`);
      }
      if ("value" in sig && (typeof sig.value !== "string" || !SAVVY_HEX128_RE.test(sig.value))) {
        errors.push("sig.value must be 128 lowercase hex chars");
      }
    }
  }
  if (allPresent(record, ["v", "seq", "prev", "kind", "payload"])) {
    try {
      const body = {
        v: record.v,
        seq: record.seq,
        prev: record.prev,
        kind: record.kind,
        payload: record.payload,
      };
      if (typeof record.hash === "string" && record.hash !== sha256Hex(canonicalizeJcs(body))) {
        errors.push("hash mismatch");
      }
    } catch (err) {
      errors.push(`record body is not canonical JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors;
}

function validateSavvyLegacy(record: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const key of SAVVY_LEGACY_FIELDS) {
    if (!(key in record)) errors.push(`missing required key '${key}'`);
  }
  for (const key of Object.keys(record)) {
    if (!(SAVVY_LEGACY_FIELDS as readonly string[]).includes(key)) {
      errors.push(`unexpected key '${key}'`);
    }
  }
  if ("seq" in record && (!isInteger(record.seq) || record.seq < 0)) {
    errors.push(`seq must be an integer >= 0, got ${JSON.stringify(record.seq)}`);
  }
  if ("prev" in record && (typeof record.prev !== "string" || !SAVVY_PREV_RE.test(record.prev))) {
    errors.push(`prev must be 'GENESIS' or 64 lowercase hex chars, got ${JSON.stringify(record.prev)}`);
  }
  if ("kind" in record && (typeof record.kind !== "string" || record.kind.length === 0)) {
    errors.push(`kind must be a non-empty string, got ${JSON.stringify(record.kind)}`);
  }
  if ("payload" in record) {
    const payloadError = savvyPayloadError(record.payload);
    if (payloadError !== null) errors.push(payloadError);
  }
  if ("hash" in record && (typeof record.hash !== "string" || !HEX64_RE.test(record.hash))) {
    errors.push(`hash must be 64 lowercase hex chars, got ${JSON.stringify(record.hash)}`);
  }
  if (allPresent(record, ["seq", "prev", "kind", "payload"])) {
    try {
      const body = {
        seq: record.seq,
        prev: record.prev,
        kind: record.kind,
        payload: record.payload,
      };
      if (typeof record.hash === "string" && record.hash !== sha256Hex(canonicalizeJcs(body))) {
        errors.push("hash mismatch");
      }
    } catch (err) {
      errors.push(`record body is not canonical JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors;
}

function allPresent(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => key in record);
}

function savvyMeaning(
  record: Record<string, unknown>,
  domain: "savvy.signed-v1" | "savvy.legacy-hash-chain",
): Record<string, unknown> {
  const payload = record.payload as Record<string, unknown>;
  return {
    domain,
    source_kind: record.kind,
    payload_kind: typeof payload.kind === "string" ? payload.kind : null,
    status: typeof payload.status === "string" ? payload.status : null,
    seq: record.seq,
    prev: record.prev,
    record_hash: record.hash,
  };
}

function verifySavvySignedNative(
  record: Record<string, unknown>,
  context: { trustStore: BridgeSourceTrustStore | null; nowMicros: number },
): BridgeNativeResult {
  const errors = validateSavvySignedV1(record);
  if (errors.length > 0) return nativeFailed(`source_invalid: ${errors.join("; ")}`);
  if (context.trustStore === null) return nativeFailed("trust_store_required");
  const sig = record.sig as Record<string, unknown>;
  const keyId = sig.key_id as string;
  const key = context.trustStore.keys.find((entry) => entry.keyId === keyId);
  if (!key) return nativeFailed("unknown_key_id");
  const validity = releaseKeyValidityError(key, context.nowMicros);
  if (validity !== null) return nativeFailed(validity);
  let keyObject: KeyObject;
  try {
    keyObject = createPublicKey(key.publicKeyPem);
  } catch {
    return nativeFailed("invalid_trust_key");
  }
  if (keyId !== `ed25519:${sha256Hex(publicKeyRawBytes(keyObject))}`) {
    return nativeFailed("key_id_mismatch");
  }
  const body = {
    v: record.v,
    seq: record.seq,
    prev: record.prev,
    kind: record.kind,
    payload: record.payload,
    hash: record.hash,
  };
  let valid = false;
  try {
    const preimage = Buffer.concat([
      SAVVY_DOMAIN,
      Buffer.from(canonicalizeJcs(body), "utf8"),
    ]);
    valid = cryptoVerify(
      null,
      preimage,
      keyObject,
      Buffer.from(sig.value as string, "hex"),
    );
  } catch {
    valid = false;
  }
  if (!valid) return nativeFailed("signature_invalid");
  return {
    state: "verified",
    reason: "ok",
    algorithm: "Ed25519",
    keyId,
    keyFingerprint: publicKeyFingerprint(keyObject),
  };
}

function verifySavvyLegacyNative(record: Record<string, unknown>): BridgeNativeResult {
  const errors = validateSavvyLegacy(record);
  if (errors.length > 0) return nativeFailed(`source_invalid: ${errors.join("; ")}`);
  return {
    state: "legacy-unchecked",
    reason: "unsigned_source_record",
    algorithm: null,
    keyId: null,
    keyFingerprint: null,
  };
}

// -- Dirgha decision receipt -------------------------------------------------

function validateDirghaDecisionReceipt(record: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (record.schema !== DECISION_RECEIPT_SCHEMA) errors.push("unsupported receipt schema");
  if (!isOneOf(record.decision, DECISION_VALUES)) errors.push("invalid decision");
  if (typeof record.actionDigest !== "string" || !DECISION_ACTION_DIGEST_RE.test(record.actionDigest)) {
    errors.push("invalid action digest");
  }
  if (!isNonEmptyString(record.actionId)) errors.push("invalid actionId");
  if (!isNonEmptyString(record.reasonCode)) errors.push("invalid reasonCode");
  if (!isRecord(record.policy)) errors.push("invalid policy");
  for (const key of ["approvals", "obligations", "evidenceRefs"] as const) {
    if (!Array.isArray(record[key])) errors.push(`invalid ${key}: expected an array`);
  }
  if (
    typeof record.issuedAt !== "string" ||
    record.issuedAt.trim().length === 0 ||
    !Number.isFinite(Date.parse(record.issuedAt))
  ) {
    errors.push("invalid issuedAt");
  }
  if (record.issuer !== null && record.issuer !== undefined && !isNonEmptyString(record.issuer)) {
    errors.push("invalid issuer");
  }
  if (record.receiptId !== undefined && typeof record.receiptId !== "string") {
    errors.push("invalid receiptId");
  }
  if (!("signature" in record) || record.signature === undefined) {
    errors.push("missing signature field");
  } else if (record.signature !== null) {
    const signature = record.signature;
    if (
      !isRecord(signature) ||
      signature.alg !== "Ed25519" ||
      !isNonEmptyString(signature.kid) ||
      typeof signature.value !== "string"
    ) {
      errors.push("invalid signature envelope");
    }
  }
  if (record.fieldDigests !== undefined) {
    const digests = record.fieldDigests;
    if (
      !isRecord(digests) ||
      Object.entries(digests).some(
        ([field, digest]) =>
          !(DECISION_SIGNED_FIELDS as readonly string[]).includes(field) ||
          typeof digest !== "string" ||
          !DECISION_FIELD_DIGEST_RE.test(digest),
      )
    ) {
      errors.push("invalid fieldDigests");
    }
  }
  return errors;
}

function dirghaDecisionMeaning(record: Record<string, unknown>): Record<string, unknown> {
  const policy = record.policy as Record<string, unknown>;
  return {
    domain: DECISION_RECEIPT_SCHEMA,
    action_id: record.actionId,
    action_digest: record.actionDigest,
    decision: record.decision,
    reason_code: record.reasonCode,
    issued_at: record.issuedAt,
    issuer: record.issuer ?? null,
    receipt_id: typeof record.receiptId === "string" ? record.receiptId : null,
    policy_keys: Object.keys(policy).sort(),
    approval_count: (record.approvals as unknown[]).length,
    obligation_count: (record.obligations as unknown[]).length,
    evidence_ref_count: (record.evidenceRefs as unknown[]).length,
    outcome_ref: record.outcomeRef ?? null,
  };
}

function verifyDirghaDecisionNative(
  record: Record<string, unknown>,
  context: { trustStore: BridgeSourceTrustStore | null; nowMicros: number },
): BridgeNativeResult {
  const errors = validateDirghaDecisionReceipt(record);
  if (errors.length > 0) return nativeFailed(`source_invalid: ${errors.join("; ")}`);
  const signature = record.signature;
  if (signature === null) {
    return {
      state: "legacy-unchecked",
      reason: "unsigned_source_record",
      algorithm: null,
      keyId: null,
      keyFingerprint: null,
    };
  }
  if (context.trustStore === null) return nativeFailed("trust_store_required");
  const kid = (signature as Record<string, unknown>).kid as string;
  const key = context.trustStore.keys.find((entry) => entry.keyId === kid);
  if (!key) return nativeFailed("unknown_key_id");
  const validity = releaseKeyValidityError(key, context.nowMicros);
  if (validity !== null) return nativeFailed(validity);
  let keyObject: KeyObject;
  try {
    keyObject = createPublicKey(key.publicKeyPem);
  } catch {
    return nativeFailed("invalid_trust_key");
  }
  const result = verifyDecisionReceipt(record, keyObject);
  if (!result.ok) {
    const reason = result.errors.includes("issuer does not match verification key")
      ? "issuer_mismatch"
      : "signature_invalid";
    return nativeFailed(reason);
  }
  return {
    state: "verified",
    reason: "ok",
    algorithm: "Ed25519",
    keyId: kid,
    keyFingerprint: publicKeyFingerprint(keyObject),
  };
}

// -- Abundance order/escrow receipt ------------------------------------------

function validateAbundanceOrderReceipt(record: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (record.schema !== ABUNDANCE_ORDER_RECEIPT_SCHEMA) {
    errors.push("unsupported receipt schema");
  }
  if (!isNonEmptyString(record.job_id)) errors.push("invalid job_id");
  if (!isTimestamp(record.generated_at)) errors.push("invalid generated_at");

  const terms = record.terms;
  if (!isRecord(terms)) {
    errors.push("invalid terms");
  } else {
    if (!isDigestRef(terms.terms_digest)) errors.push("invalid terms.terms_digest");
    if (!isInteger(terms.terms_revision) || terms.terms_revision < 0) {
      errors.push("invalid terms.terms_revision");
    }
    if (terms.accepted_terms_digest !== null && !isDigestRef(terms.accepted_terms_digest)) {
      errors.push("invalid terms.accepted_terms_digest");
    }
    if (terms.bid_id !== null && typeof terms.bid_id !== "string") errors.push("invalid terms.bid_id");
    if (terms.bid_digest !== null && !isDigestRef(terms.bid_digest)) {
      errors.push("invalid terms.bid_digest");
    }
  }

  const execution = record.execution;
  if (!isRecord(execution)) {
    errors.push("invalid execution");
  } else {
    if (!isOneOf(execution.execution_state, ABUNDANCE_EXECUTION_STATES)) {
      errors.push("invalid execution.execution_state");
    }
    if (!Array.isArray(execution.deliveries)) {
      errors.push("invalid execution.deliveries");
    } else {
      execution.deliveries.forEach((delivery, index) => {
        if (!isRecord(delivery)) {
          errors.push(`invalid execution.deliveries[${index}]`);
          return;
        }
        if (!isNonEmptyString(delivery.delivery_id)) {
          errors.push(`invalid execution.deliveries[${index}].delivery_id`);
        }
        if (!isNonEmptyString(delivery.milestone_id)) {
          errors.push(`invalid execution.deliveries[${index}].milestone_id`);
        }
        if (
          delivery.execution_receipt_digest !== null &&
          !isDigestRef(delivery.execution_receipt_digest)
        ) {
          errors.push(`invalid execution.deliveries[${index}].execution_receipt_digest`);
        }
        if (!isOneOf(delivery.status, ABUNDANCE_DELIVERY_STATUSES)) {
          errors.push(`invalid execution.deliveries[${index}].status`);
        }
      });
    }
    if (!Array.isArray(execution.verification_results)) {
      errors.push("invalid execution.verification_results");
    } else {
      execution.verification_results.forEach((result, index) => {
        if (!isRecord(result)) {
          errors.push(`invalid execution.verification_results[${index}]`);
          return;
        }
        if (!isNonEmptyString(result.milestone_id)) {
          errors.push(`invalid execution.verification_results[${index}].milestone_id`);
        }
        if (result.decision !== "accepted" && result.decision !== "rejected") {
          errors.push(`invalid execution.verification_results[${index}].decision`);
        }
        if (!isNonEmptyString(result.verified_by)) {
          errors.push(`invalid execution.verification_results[${index}].verified_by`);
        }
        if (!isTimestamp(result.verified_at)) {
          errors.push(`invalid execution.verification_results[${index}].verified_at`);
        }
        if (!Array.isArray(result.evidence_refs)) {
          errors.push(`invalid execution.verification_results[${index}].evidence_refs`);
        }
      });
    }
  }

  const financial = record.financial;
  if (!isRecord(financial)) {
    errors.push("invalid financial");
  } else {
    if (!isOneOf(financial.funds_state, ABUNDANCE_FUNDS_STATES)) {
      errors.push("invalid financial.funds_state");
    }
    if (!Array.isArray(financial.obligations)) errors.push("invalid financial.obligations");
    if (!Array.isArray(financial.operations)) {
      errors.push("invalid financial.operations");
    } else {
      financial.operations.forEach((operation, index) => {
        if (!isRecord(operation)) {
          errors.push(`invalid financial.operations[${index}]`);
          return;
        }
        if (!isNonEmptyString(operation.operation_id)) {
          errors.push(`invalid financial.operations[${index}].operation_id`);
        }
        if (!isOneOf(operation.kind, ABUNDANCE_OPERATION_KINDS)) {
          errors.push(`invalid financial.operations[${index}].kind`);
        }
        if (!isOneOf(operation.status, ABUNDANCE_OPERATION_STATUSES)) {
          errors.push(`invalid financial.operations[${index}].status`);
        }
        if (!isDigestRef(operation.request_digest)) {
          errors.push(`invalid financial.operations[${index}].request_digest`);
        }
        if (
          !Array.isArray(operation.transaction_refs) ||
          operation.transaction_refs.some((ref) => typeof ref !== "string")
        ) {
          errors.push(`invalid financial.operations[${index}].transaction_refs`);
        }
      });
    }
    if (
      !Array.isArray(financial.ledger_transaction_refs) ||
      financial.ledger_transaction_refs.some((ref) => typeof ref !== "string")
    ) {
      errors.push("invalid financial.ledger_transaction_refs");
    }
    if (!isOneOf(financial.external_state, ABUNDANCE_EXTERNAL_STATES)) {
      errors.push("invalid financial.external_state");
    }
    if (typeof financial.paid !== "boolean") errors.push("invalid financial.paid");
    if (!isRecord(financial.zero_rake) || typeof financial.zero_rake.platform_fee_minor !== "string") {
      errors.push("invalid financial.zero_rake");
    }
  }

  if (!Array.isArray(record.approvals)) {
    errors.push("invalid approvals");
  } else {
    record.approvals.forEach((approval, index) => {
      if (!isRecord(approval)) {
        errors.push(`invalid approvals[${index}]`);
        return;
      }
      if (!isNonEmptyString(approval.approval_id)) errors.push(`invalid approvals[${index}].approval_id`);
      if (!isOneOf(approval.action, ABUNDANCE_APPROVAL_ACTIONS)) {
        errors.push(`invalid approvals[${index}].action`);
      }
      if (!isDigestRef(approval.input_digest)) errors.push(`invalid approvals[${index}].input_digest`);
      if (!isOneOf(approval.decision, ABUNDANCE_APPROVAL_DECISIONS)) {
        errors.push(`invalid approvals[${index}].decision`);
      }
    });
  }
  if (!Array.isArray(record.disputes)) errors.push("invalid disputes");

  const events = record.events;
  if (!isRecord(events)) {
    errors.push("invalid events");
  } else {
    if (!isInteger(events.last_seq) || events.last_seq < 0) errors.push("invalid events.last_seq");
    if (!isDigestRef(events.chain_head)) errors.push("invalid events.chain_head");
    if (typeof events.chain_valid !== "boolean") errors.push("invalid events.chain_valid");
  }
  return errors;
}

function abundanceOrderReceiptMeaning(record: Record<string, unknown>): Record<string, unknown> {
  const terms = record.terms as Record<string, unknown>;
  const execution = record.execution as Record<string, unknown>;
  const financial = record.financial as Record<string, unknown>;
  const events = record.events as Record<string, unknown>;
  const deliveries = execution.deliveries as Array<Record<string, unknown>>;
  const operations = financial.operations as Array<Record<string, unknown>>;
  const approvals = record.approvals as Array<Record<string, unknown>>;
  return {
    domain: ABUNDANCE_ORDER_RECEIPT_SCHEMA,
    job_id: record.job_id,
    generated_at: record.generated_at,
    terms_digest: terms.terms_digest,
    accepted_terms_digest: terms.accepted_terms_digest,
    execution_state: execution.execution_state,
    funds_state: financial.funds_state,
    paid: financial.paid,
    ledger_transaction_refs: [...(financial.ledger_transaction_refs as string[])],
    operation_request_digests: operations.map((operation) => operation.request_digest),
    execution_receipt_digests: deliveries
      .map((delivery) => delivery.execution_receipt_digest)
      .filter((digest): digest is string => typeof digest === "string"),
    approval_input_digests: approvals.map((approval) => approval.input_digest),
    chain_head: events.chain_head,
    chain_valid: events.chain_valid,
  };
}

function verifyAbundanceNative(record: Record<string, unknown>): BridgeNativeResult {
  const errors = validateAbundanceOrderReceipt(record);
  if (errors.length > 0) return nativeFailed(`source_invalid: ${errors.join("; ")}`);
  return {
    state: "legacy-unchecked",
    reason: "unsigned_source_record",
    algorithm: null,
    keyId: null,
    keyFingerprint: null,
  };
}

// -- Adapter registry and detection -----------------------------------------

interface BridgeAdapter {
  readonly id: BridgeSourceFormat;
  readonly version: number;
  readonly sourceFormat: BridgeSourceFormat;
  readonly sourceVersions: readonly string[];
  validate(record: Record<string, unknown>): string[];
  kind(record: Record<string, unknown>): string;
  meaning(record: Record<string, unknown>): Record<string, unknown>;
  verifyNative(
    record: Record<string, unknown>,
    context: { trustStore: BridgeSourceTrustStore | null; nowMicros: number },
  ): BridgeNativeResult;
}

const BRIDGE_ADAPTERS: readonly BridgeAdapter[] = [
  {
    id: "savvy.signed-v1",
    version: BRIDGE_ADAPTER_VERSION,
    sourceFormat: "savvy.signed-v1",
    sourceVersions: ["1"],
    validate: validateSavvySignedV1,
    kind: (record) => record.kind as string,
    meaning: (record) => savvyMeaning(record, "savvy.signed-v1"),
    verifyNative: verifySavvySignedNative,
  },
  {
    id: "savvy.legacy-hash-chain",
    version: BRIDGE_ADAPTER_VERSION,
    sourceFormat: "savvy.legacy-hash-chain",
    sourceVersions: ["1"],
    validate: validateSavvyLegacy,
    kind: (record) => record.kind as string,
    meaning: (record) => savvyMeaning(record, "savvy.legacy-hash-chain"),
    verifyNative: (record) => verifySavvyLegacyNative(record),
  },
  {
    id: "dirgha.decision-receipt",
    version: BRIDGE_ADAPTER_VERSION,
    sourceFormat: "dirgha.decision-receipt",
    sourceVersions: ["1"],
    validate: validateDirghaDecisionReceipt,
    kind: () => "decision",
    meaning: dirghaDecisionMeaning,
    verifyNative: verifyDirghaDecisionNative,
  },
  {
    id: "abundance.order-receipt",
    version: BRIDGE_ADAPTER_VERSION,
    sourceFormat: "abundance.order-receipt",
    sourceVersions: ["1"],
    validate: validateAbundanceOrderReceipt,
    kind: () => "order-receipt",
    meaning: abundanceOrderReceiptMeaning,
    verifyNative: (record) => verifyAbundanceNative(record),
  },
];

function findAdapterFamily(format: string): BridgeAdapter | null {
  return BRIDGE_ADAPTERS.find((adapter) => adapter.sourceFormat === format) ?? null;
}

function findAdapter(id: string, version: number): BridgeAdapter | null {
  return (
    BRIDGE_ADAPTERS.find((adapter) => adapter.id === id && adapter.version === version) ?? null
  );
}

/**
 * Detect the source format family and declared version from a record shape.
 * Unknown versions of a known family are returned so the caller can fail
 * closed with `unsupported_source_version` instead of guessing.
 */
export function detectBridgeSource(
  record: unknown,
): { format: BridgeSourceFormat; version: string } | null {
  if (!isRecord(record)) return null;
  if (typeof record.schema === "string") {
    const dirgha = /^dirgha\.decision-receipt\/(.+)$/.exec(record.schema);
    if (dirgha) return { format: "dirgha.decision-receipt", version: dirgha[1]! };
    const abundance = /^abundance\.order-receipt\.v(.+)$/.exec(record.schema);
    if (abundance) return { format: "abundance.order-receipt", version: abundance[1]! };
    return null;
  }
  if ("v" in record || "sig" in record) {
    if ("v" in record) return { format: "savvy.signed-v1", version: String(record.v) };
    return null;
  }
  if (
    "seq" in record &&
    "prev" in record &&
    "kind" in record &&
    "payload" in record &&
    "hash" in record
  ) {
    return { format: "savvy.legacy-hash-chain", version: "1" };
  }
  return null;
}

// -- Payload creation and emission ------------------------------------------

function resolveAdapterForSource(
  record: unknown,
): { adapter: BridgeAdapter; version: string; record: Record<string, unknown> } {
  if (!isRecord(record)) throw new BridgeInputError("source record must be a JSON object");
  const detected = detectBridgeSource(record);
  if (detected === null) throw new BridgeInputError("unsupported source format");
  const family = findAdapterFamily(detected.format);
  if (family === null) throw new BridgeInputError(`unsupported source format: ${detected.format}`);
  if (!family.sourceVersions.includes(detected.version)) {
    throw new BridgeInputError(
      `unsupported source version: ${detected.format} version ${detected.version}`,
    );
  }
  return { adapter: family, version: detected.version, record };
}

/**
 * Validate a source record, run native verification and build the bridge
 * payload. Throws `BridgeInputError` when the source is malformed, its
 * version is unsupported or native verification fails.
 */
export function createBridgePayload(source: unknown, options: BridgeSourceOptions = {}): BridgePayload {
  const { adapter, version, record } = resolveAdapterForSource(source);
  const errors = adapter.validate(record);
  if (errors.length > 0) {
    throw new BridgeInputError(`invalid ${adapter.sourceFormat} source: ${errors.join("; ")}`);
  }
  const nowMicros = clockMicrosOrThrow(options.now);
  const trustStore =
    options.sourceTrustStore !== undefined
      ? parseBridgeSourceTrustStore(options.sourceTrustStore)
      : null;
  const native = adapter.verifyNative(record, { trustStore, nowMicros });
  if (native.state === "failed") {
    throw new BridgeInputError(`native verification failed: ${native.reason}`);
  }
  let canonical: string;
  try {
    canonical = canonicalizeJcs(record);
  } catch (error) {
    throw new BridgeInputError(
      `source record is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const embedded = JSON.parse(canonical) as Record<string, unknown>;
  const payload: BridgePayload = {
    schema: BRIDGE_PAYLOAD_SCHEMA,
    adapter: { id: adapter.id, version: adapter.version },
    source: {
      format: adapter.sourceFormat,
      version,
      kind: adapter.kind(record),
      digest: `sha256:${sha256Hex(canonical)}`,
      record: embedded,
    },
    meaning: adapter.meaning(record),
    native: {
      state: native.state,
      algorithm: native.algorithm,
      keyId: native.keyId,
      keyFingerprint: native.keyFingerprint,
      reason: native.reason,
    },
  };
  return payload;
}

/** Sign one bridge payload and wrap it in a canonical chain entry. */
export function emitBridgeEntry(
  source: unknown,
  seq: number,
  prevHash: string | null,
  options: BridgeEmitOptions,
): ChainEntry {
  if (!isInteger(seq) || seq < 0) throw new BridgeInputError("seq must be a non-negative integer");
  if (prevHash !== null && (typeof prevHash !== "string" || !HEX64_RE.test(prevHash))) {
    throw new BridgeInputError("prevHash must be null or 64 lowercase hex chars");
  }
  if (!isNonEmptyString(options.bridgeKeyId)) {
    throw new BridgeInputError("bridgeKeyId must be a non-empty string");
  }
  if (options.issuedAt !== undefined && !isTimestamp(options.issuedAt)) {
    throw new BridgeInputError("issuedAt must be an RFC 3339 timestamp");
  }
  const payload = createBridgePayload(source, options);
  const receipt = signReceipt(payload as unknown as Record<string, unknown>, options.bridgePrivateKey, {
    keyId: options.bridgeKeyId,
    kind: BRIDGE_RECEIPT_KIND,
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(options.issuedAt !== undefined ? { issuedAt: options.issuedAt } : {}),
  });
  return createChainEntry(receipt, seq, prevHash);
}

/**
 * Map a list of source records into one linked canonical chain. When
 * `options.nonce` is supplied, entry `i` uses `${nonce}-${i}` so nonces stay
 * unique across the chain.
 */
export function emitBridgeChain(
  sources: readonly unknown[],
  options: BridgeEmitOptions,
): ChainEntry[] {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new BridgeInputError("at least one source record is required");
  }
  const entries: ChainEntry[] = [];
  let prev: string | null = null;
  for (let index = 0; index < sources.length; index += 1) {
    const entry = emitBridgeEntry(sources[index], index, prev, {
      ...options,
      ...(options.nonce !== undefined ? { nonce: `${options.nonce}-${index}` } : {}),
    });
    entries.push(entry);
    prev = entry.entry_hash;
  }
  return entries;
}

/** Canonical JSONL: one chain entry per line, trailing newline. */
export function exportBridgeEntries(entries: readonly ChainEntry[]): string {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new BridgeInputError("at least one bridge entry is required");
  }
  return `${entries.map((entry) => canonicalizeJcs(entry)).join("\n")}\n`;
}

/** Parse bridge entries JSONL. Blank lines are ignored; malformed JSON throws. */
export function parseBridgeEntries(text: string): unknown[] {
  if (typeof text !== "string") throw new BridgeInputError("bridge entries input must be a string");
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line, index) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new BridgeInputError(`malformed bridge entry JSON at line ${index + 1}`);
    }
  });
}

// -- Verification ------------------------------------------------------------

function readBridgePayload(payload: unknown): { value: BridgePayload | null; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(payload)) return { value: null, errors: ["malformed bridge payload"] };
  if (payload.schema !== BRIDGE_PAYLOAD_SCHEMA) {
    errors.push("kind_payload_mismatch: bridge payload schema missing");
  }
  const adapter = payload.adapter;
  if (
    !isRecord(adapter) ||
    !isNonEmptyString(adapter.id) ||
    !isInteger(adapter.version) ||
    adapter.version < 1
  ) {
    errors.push("malformed bridge payload: adapter");
  }
  const source = payload.source;
  if (
    !isRecord(source) ||
    !isNonEmptyString(source.format) ||
    !isNonEmptyString(source.version) ||
    !isNonEmptyString(source.kind) ||
    !isDigestRef(source.digest) ||
    !isRecord(source.record)
  ) {
    errors.push("malformed bridge payload: source");
  }
  if (!isRecord(payload.meaning)) errors.push("malformed bridge payload: meaning");
  const native = payload.native;
  if (
    !isRecord(native) ||
    (native.state !== "verified" && native.state !== "legacy-unchecked") ||
    (native.algorithm !== null && native.algorithm !== "Ed25519") ||
    (native.keyId !== null && typeof native.keyId !== "string") ||
    (native.keyFingerprint !== null && typeof native.keyFingerprint !== "string") ||
    !isNonEmptyString(native.reason)
  ) {
    errors.push("malformed bridge payload: native");
  }
  if (errors.length > 0) return { value: null, errors };
  return { value: payload as unknown as BridgePayload, errors: [] };
}

interface BridgeKeyContext {
  trustStore: ReleaseTrustKey[] | null;
  publicKey: CryptoKeyInput | null;
  nowMicros: number;
  now: string | Date | undefined;
}

function verifyCanonicalBridgeReceipt(
  receipt: Record<string, unknown>,
  context: BridgeKeyContext,
): string[] {
  const errors: string[] = [];
  if (detectFormat(receipt) !== "canonical") {
    return ["receipt is not canonical dirgha.receipt/v1"];
  }
  const keyId = receipt.key_id as string;
  if (context.trustStore !== null) {
    const key = context.trustStore.find((entry) => entry.keyId === keyId);
    if (!key) return ["unknown bridge key_id"];
    const validity = releaseKeyValidityError(key, context.nowMicros);
    if (validity !== null) return [validity];
    let keyObject: KeyObject;
    try {
      keyObject = createPublicKey(key.publicKeyPem);
    } catch {
      return ["invalid bridge trust key"];
    }
    const result = verifyReceipt(receipt, {
      publicKey: keyObject,
      keyId,
      ...(context.now !== undefined ? { now: context.now } : {}),
    });
    if (!result.ok) errors.push(`receipt ${result.reason}`);
    else if (result.state !== "verified") errors.push(`receipt is ${result.state}`);
    return errors;
  }
  const result = verifyReceipt(receipt, {
    publicKey: context.publicKey as CryptoKeyInput,
    keyId,
    ...(context.now !== undefined ? { now: context.now } : {}),
  });
  if (!result.ok) errors.push(`receipt ${result.reason}`);
  else if (result.state !== "verified") errors.push(`receipt is ${result.state}`);
  return errors;
}

function emptyEntryReport(index: number): BridgeEntryReport {
  return {
    index,
    seq: null,
    entryHash: null,
    adapter: null,
    adapterVersion: null,
    sourceFormat: null,
    sourceVersion: null,
    sourceKind: null,
    sourceDigest: null,
    sourceDigestMatches: false,
    nativeState: null,
    state: "failed",
    keyId: null,
    keyFingerprint: null,
    errors: [],
  };
}

function failedReport(errors: string[]): BridgeVerificationReport {
  return {
    schema: BRIDGE_VERIFICATION_SCHEMA,
    verified: false,
    state: "failed",
    entries: [],
    counts: { total: 0, verified: 0, legacyUnchecked: 0, failed: 0 },
    chain: { ok: false, entries: 0, headHash: null, errors },
    legal_conformance: LEGAL_CONFORMANCE,
    trustedTime: false,
    errors,
  };
}

/**
 * Verify canonical bridge chain entries offline: chain linkage, canonical
 * receipt signatures, source digest binding, kind/meaning validation and
 * native source verification. A legacy or unsigned source record stays
 * `legacy-unchecked`; it is never promoted to `verified`.
 */
export function verifyBridgeChain(
  entries: readonly unknown[],
  options: BridgeVerifyOptions = {},
): BridgeVerificationReport {
  if (!Array.isArray(entries) || entries.length === 0) {
    return failedReport(["entries must be a non-empty array"]);
  }
  const nowMicros = clockMicrosOrThrow(options.now);
  let bridgeKeys: ReleaseTrustKey[] | null = null;
  if (options.bridgeTrustStore !== undefined) {
    try {
      bridgeKeys = parseReleaseTrustStore(options.bridgeTrustStore).keys;
    } catch (error) {
      throw new BridgeInputError(error instanceof Error ? error.message : String(error));
    }
  }
  if (bridgeKeys === null && options.bridgePublicKey === undefined) {
    throw new BridgeInputError("bridge verification requires a bridge trust store or public key");
  }
  const sourceTrust =
    options.sourceTrustStore !== undefined
      ? parseBridgeSourceTrustStore(options.sourceTrustStore)
      : null;
  let pinnedKey: KeyObject | null = null;
  if (options.bridgePublicKey !== undefined) {
    try {
      pinnedKey = toPublicKeyObject(options.bridgePublicKey);
    } catch (error) {
      throw new BridgeInputError(
        `invalid bridge public key: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const keyContext: BridgeKeyContext = {
    trustStore: bridgeKeys,
    publicKey: pinnedKey,
    nowMicros,
    now: options.now,
  };

  const reports: BridgeEntryReport[] = [];
  const chainErrors: string[] = [];
  let prevHash: string | null = null;

  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index];
    const report = emptyEntryReport(index);
    const errors = report.errors;
    const entryChainErrors: string[] = [];
    if (!isRecord(raw)) {
      errors.push("malformed entry");
      entryChainErrors.push("malformed entry");
      reports.push(report);
      prevHash = null;
      continue;
    }
    report.seq = typeof raw.seq === "number" ? raw.seq : null;
    report.entryHash = typeof raw.entry_hash === "string" ? raw.entry_hash : null;
    if (raw.schema !== CHAIN_ENTRY_SCHEMA) {
      errors.push("unsupported chain entry schema");
      entryChainErrors.push("unsupported chain entry schema");
    }
    if (!isInteger(raw.seq) || raw.seq !== index) {
      errors.push(`sequence mismatch (expected ${index})`);
      entryChainErrors.push(`sequence mismatch (expected ${index})`);
    }
    const expectedPrev = index === 0 ? null : prevHash;
    if (raw.prev_hash !== expectedPrev) {
      errors.push("prev_hash mismatch");
      entryChainErrors.push("prev_hash mismatch");
    }
    if (typeof raw.entry_hash !== "string" || !HEX64_RE.test(raw.entry_hash)) {
      errors.push("invalid entry_hash");
      entryChainErrors.push("invalid entry_hash");
    }
    const receipt = raw.receipt;
    if (!isRecord(receipt)) {
      errors.push("malformed receipt");
      entryChainErrors.push("malformed receipt");
    } else {
      if (detectFormat(receipt) !== "canonical") {
        errors.push("receipt is not canonical dirgha.receipt/v1");
        entryChainErrors.push("receipt is not canonical dirgha.receipt/v1");
      } else {
        if (
          typeof raw.seq === "number" &&
          (typeof raw.prev_hash === "string" || raw.prev_hash === null) &&
          typeof raw.entry_hash === "string"
        ) {
          const expectedHash = chainEntryHash(
            raw.seq,
            raw.prev_hash as string | null,
            receipt as unknown as CanonicalReceipt,
          );
          if (raw.entry_hash !== expectedHash) {
            errors.push("entry_hash mismatch");
            entryChainErrors.push("entry_hash mismatch");
          }
        }
        const canonicalErrors = verifyCanonicalBridgeReceipt(receipt, keyContext);
        errors.push(...canonicalErrors);
        entryChainErrors.push(...canonicalErrors);
        if (receipt.kind !== BRIDGE_RECEIPT_KIND) {
          errors.push(`kind_mismatch: expected ${BRIDGE_RECEIPT_KIND}`);
        }
        const parsed = readBridgePayload(receipt.payload);
        if (parsed.value === null) {
          errors.push(...parsed.errors);
        } else {
          const bridgePayload = parsed.value;
          report.adapter = bridgePayload.adapter.id;
          report.adapterVersion = bridgePayload.adapter.version;
          report.sourceFormat = bridgePayload.source.format;
          report.sourceVersion = bridgePayload.source.version;
          report.sourceKind = bridgePayload.source.kind;
          report.sourceDigest = bridgePayload.source.digest;
          report.nativeState = bridgePayload.native.state;

          const adapter = findAdapter(bridgePayload.adapter.id, bridgePayload.adapter.version);
          if (adapter === null) {
            if (findAdapterFamily(bridgePayload.adapter.id) === null) {
              errors.push(`unsupported_adapter: ${bridgePayload.adapter.id}`);
            } else {
              errors.push(
                `unsupported_adapter_version: ${bridgePayload.adapter.id} v${bridgePayload.adapter.version}`,
              );
            }
          } else if (adapter.sourceFormat !== bridgePayload.source.format) {
            errors.push(
              `adapter_source_mismatch: ${adapter.id} cannot map ${bridgePayload.source.format}`,
            );
          } else if (!adapter.sourceVersions.includes(bridgePayload.source.version)) {
            errors.push(
              `unsupported_source_version: ${bridgePayload.source.format} version ${bridgePayload.source.version}`,
            );
          } else {
            let computedDigest: string | null = null;
            try {
              computedDigest = bridgeSourceDigest(bridgePayload.source.record);
            } catch {
              errors.push("source record is not canonical JSON");
            }
            if (computedDigest !== null) {
              report.sourceDigestMatches = computedDigest === bridgePayload.source.digest;
              if (!report.sourceDigestMatches) errors.push("source_digest_mismatch");
            }
            const validationErrors = adapter.validate(bridgePayload.source.record);
            if (validationErrors.length > 0) {
              errors.push(`source_invalid: ${validationErrors.join("; ")}`);
            } else {
              const derivedKind = adapter.kind(bridgePayload.source.record);
              if (derivedKind !== bridgePayload.source.kind) {
                errors.push(`source_kind_mismatch: expected ${derivedKind}`);
              }
              let meaningMatches = false;
              try {
                meaningMatches =
                  canonicalizeJcs(adapter.meaning(bridgePayload.source.record)) ===
                  canonicalizeJcs(bridgePayload.meaning);
              } catch {
                meaningMatches = false;
              }
              if (!meaningMatches) errors.push("meaning_mismatch");
              const native = adapter.verifyNative(bridgePayload.source.record, {
                trustStore: sourceTrust,
                nowMicros,
              });
              report.keyId = native.keyId;
              report.keyFingerprint = native.keyFingerprint;
              if (native.state === "failed") {
                errors.push(`native_verification_failed: ${native.reason}`);
              } else if (bridgePayload.native.state !== native.state) {
                errors.push(
                  `native_state_mismatch: recorded ${bridgePayload.native.state}, verified ${native.state}`,
                );
              } else if (
                bridgePayload.native.algorithm !== native.algorithm ||
                bridgePayload.native.keyId !== native.keyId ||
                bridgePayload.native.keyFingerprint !== native.keyFingerprint
              ) {
                errors.push("native_trust_mismatch");
              } else if (bridgePayload.native.reason !== native.reason) {
                errors.push("native_reason_mismatch");
              } else if (errors.length === 0) {
                report.state = native.state;
              }
            }
          }
        }
      }
    }
    for (const error of entryChainErrors) chainErrors.push(`entry[${index}]: ${error}`);
    reports.push(report);
    prevHash =
      typeof raw.entry_hash === "string" && HEX64_RE.test(raw.entry_hash)
        ? raw.entry_hash
        : null;
  }

  const verifiedCount = reports.filter((entry) => entry.state === "verified").length;
  const legacyCount = reports.filter((entry) => entry.state === "legacy-unchecked").length;
  const failedCount = reports.filter((entry) => entry.state === "failed").length;
  const state: BridgeEntryState =
    failedCount > 0 ? "failed" : legacyCount > 0 ? "legacy-unchecked" : "verified";
  const errors = reports.flatMap((entry) =>
    entry.errors.map((error) => `entry[${entry.index}]: ${error}`),
  );
  const last = reports[reports.length - 1];
  return {
    schema: BRIDGE_VERIFICATION_SCHEMA,
    verified: state === "verified",
    state,
    entries: reports,
    counts: {
      total: reports.length,
      verified: verifiedCount,
      legacyUnchecked: legacyCount,
      failed: failedCount,
    },
    chain: {
      ok: chainErrors.length === 0 && reports.length === entries.length,
      entries: reports.length,
      headHash: last?.entryHash ?? null,
      errors: chainErrors,
    },
    legal_conformance: LEGAL_CONFORMANCE,
    trustedTime: false,
    errors,
  };
}

/** Escape dynamic text for the human-readable report; JSON is authoritative. */
export function escapeBridgeReportText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Human-readable bridge verification summary; every dynamic value is escaped. */
export function renderBridgeReportText(report: BridgeVerificationReport): string {
  const lines = [
    "Receipt bridge verification",
    `State: ${report.state}`,
    `Verified: ${report.verified ? "true" : "false"}`,
    `Entries: ${report.counts.total} (verified ${report.counts.verified}, legacy-unchecked ${report.counts.legacyUnchecked}, failed ${report.counts.failed})`,
    `Chain: ${report.chain.ok ? "ok" : "failed"} (${report.chain.entries} entries, head ${escapeBridgeReportText(report.chain.headHash ?? "(none)")})`,
    `Legal conformance: ${report.legal_conformance}`,
    `Trusted time: ${report.trustedTime ? "true" : "false"}`,
    "",
    "Entries:",
    ...report.entries.flatMap((entry) => [
      `  [${entry.index}] state=${entry.state} adapter=${escapeBridgeReportText(entry.adapter ?? "(none)")} v${entry.adapterVersion ?? "?"} source=${escapeBridgeReportText(entry.sourceFormat ?? "(none)")}@${escapeBridgeReportText(entry.sourceVersion ?? "?")} kind=${escapeBridgeReportText(entry.sourceKind ?? "(none)")} native=${entry.nativeState ?? "(none)"} key=${escapeBridgeReportText(entry.keyId ?? "(none)")}`,
      ...(entry.errors.length > 0
        ? [`    errors: ${entry.errors.map(escapeBridgeReportText).join("; ")}`]
        : []),
    ]),
  ];
  return `${lines.join("\n")}\n`;
}

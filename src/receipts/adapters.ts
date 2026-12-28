/**
 * Adapter layer between existing Dirgha records and the canonical
 * `dirgha.receipt/v1` format.
 *
 * Legacy records keep their own verifiers. Emit helpers wrap the lossless
 * source record in a canonical payload and re-sign it under a canonical key;
 * verify helpers either verify the legacy record with a pinned key/resolver or
 * report an honest `legacy-unchecked` state when no key or signature exists.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import {
  canonicalizeJcs,
  decodeBase64UrlStrict,
  isRecord,
  sha256Hex,
  toPublicKeyObject,
  type CryptoKeyInput,
} from "./canonical.js";
import {
  DECISION_RECEIPT_SCHEMA,
  EVIDENCE_BUNDLE_SCHEMA,
  verifyBundle,
  verifyReceipt as verifyDecisionReceiptSignature,
  type DecisionReceipt,
} from "../evidence/decision-receipt.js";
import { checkpointReceiptErrors } from "../evidence/checkpoint.js";
import {
  CHAIN_ENTRY_SCHEMA,
  RECEIPT_SCHEMA,
  type CanonicalReceipt,
  type ReceiptVerification,
} from "./schema.js";
import {
  detectFormat,
  signReceipt,
  verifyReceipt,
  type ReceiptVerifyOptions,
} from "./receipt.js";
import {
  clockMicros,
  keyClockError,
  normalizeKeyResolver,
  INVALID_CLOCK,
} from "./trust-store.js";
import {
  TRACE_SCHEMA_VERSION,
  verifyTraceDocument,
  type TraceDocument,
} from "../safety/lokahi-trace.js";

export const AUDIT_ENTRY_SOURCE_SCHEMA = "dirgha.audit-entry/1" as const;

export interface AdapterEmitOptions {
  keyId: string;
  kind?: string;
  nonce?: string;
  issuedAt?: string;
}

export interface AggregateVerification extends ReceiptVerification {
  verified?: number;
  total?: number;
  results?: ReceiptVerification[];
  integrity_ok?: boolean;
}

interface AuditEntryLike extends Record<string, unknown> {
  id: string;
  ts: string;
  kind: string;
  prevHash: string;
  hash: string;
  payload: unknown;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function decisionPayload(record: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source_schema: DECISION_RECEIPT_SCHEMA,
    action_id: record.actionId ?? null,
    action_digest: record.actionDigest ?? null,
    decision: record.decision ?? null,
    reason_code: record.reasonCode ?? null,
    issued_at: record.issuedAt ?? null,
    issuer: record.issuer ?? null,
    source_record: cloneJson(record),
  };
  if (typeof record.receiptId === "string") payload.receipt_id = record.receiptId;
  return payload;
}

/** Emit a canonical receipt from a `dirgha.decision-receipt/1` record. */
export function emitFromDecisionReceipt(
  record: unknown,
  privateKey: CryptoKeyInput,
  options: AdapterEmitOptions,
): CanonicalReceipt {
  if (!isRecord(record) || record.schema !== DECISION_RECEIPT_SCHEMA) {
    throw new Error("decision receipt record must have schema dirgha.decision-receipt/1");
  }
  const issuedAt =
    options.issuedAt ??
    (typeof record.issuedAt === "string" && record.issuedAt.length > 0
      ? record.issuedAt
      : undefined);
  return signReceipt(decisionPayload(record), privateKey, {
    keyId: options.keyId,
    kind: options.kind ?? "decision",
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
  });
}

/** Extract the lossless decision-receipt record from a canonical receipt. */
export function decisionReceiptFromCanonical(receipt: unknown): DecisionReceipt | null {
  if (!isRecord(receipt)) return null;
  const payload = receipt.payload;
  if (!isRecord(payload)) return null;
  if (payload.source_schema !== DECISION_RECEIPT_SCHEMA) return null;
  if (!isRecord(payload.source_record)) return null;
  return cloneJson(payload.source_record) as unknown as DecisionReceipt;
}

function auditPayload(record: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source_schema: AUDIT_ENTRY_SOURCE_SCHEMA,
    audit_id: record.id ?? null,
    audit_kind: record.kind ?? null,
    ts: record.ts ?? null,
    prev_hash: record.prevHash ?? null,
    entry_hash: record.hash ?? null,
    source_record: cloneJson(record),
  };
  if (typeof record.sessionId === "string") payload.session_id = record.sessionId;
  return payload;
}

/** Emit a canonical receipt from a hash-chained audit-log entry. */
export function emitFromAuditEntry(
  entry: unknown,
  privateKey: CryptoKeyInput,
  options: AdapterEmitOptions,
): CanonicalReceipt {
  if (!isRecord(entry)) throw new Error("audit entry must be an object");
  if (
    typeof entry.id !== "string" ||
    typeof entry.ts !== "string" ||
    typeof entry.kind !== "string" ||
    typeof entry.prevHash !== "string" ||
    typeof entry.hash !== "string"
  ) {
    throw new Error("audit entry is missing id/ts/kind/prevHash/hash");
  }
  const issuedAt =
    options.issuedAt ?? (entry.ts.length > 0 ? entry.ts : undefined);
  return signReceipt(auditPayload(entry), privateKey, {
    keyId: options.keyId,
    kind: options.kind ?? "audit",
    ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
  });
}

/** Extract the lossless audit-log record from a canonical receipt. */
export function auditEntryFromCanonical(receipt: unknown): Record<string, unknown> | null {
  if (!isRecord(receipt)) return null;
  const payload = receipt.payload;
  if (!isRecord(payload)) return null;
  if (payload.source_schema !== AUDIT_ENTRY_SOURCE_SCHEMA) return null;
  if (!isRecord(payload.source_record)) return null;
  return cloneJson(payload.source_record);
}

function legacyFail(
  format: string,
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

function legacyUnchecked(
  format: string,
  reason: string,
  extra: Partial<ReceiptVerification> = {},
): ReceiptVerification {
  return {
    ok: false,
    reason,
    format,
    trust: "chain-only",
    state: "legacy-unchecked",
    legacy_unchecked: true,
    ...extra,
  };
}

function evidenceKeyInput(key: CryptoKeyInput): string | KeyObject {
  if (typeof key === "string") return key;
  if (key instanceof Uint8Array) return toPublicKeyObject(key);
  return key;
}

/**
 * Verify a legacy `dirgha.decision-receipt/1` record. With a pinned key or a
 * resolver key it verifies the legacy Ed25519 signature; without either it
 * reports `legacy-unchecked` instead of claiming success.
 */
export function verifyLegacyDecisionReceipt(
  record: unknown,
  options: ReceiptVerifyOptions = {},
): ReceiptVerification {
  if (!isRecord(record) || record.schema !== DECISION_RECEIPT_SCHEMA) {
    return legacyFail("legacy-decision", "malformed_legacy_record");
  }
  const receiptSha = sha256Hex(canonicalizeJcs(record));
  const signature = record.signature;
  const kid =
    isRecord(signature) && typeof signature.kid === "string" ? signature.kid : undefined;

  let key: string | KeyObject | null = null;
  if (options.publicKey !== undefined) {
    key = evidenceKeyInput(options.publicKey);
  } else {
    const resolver = normalizeKeyResolver(options.keyResolver);
    if (resolver && kid !== undefined) {
      const entry = resolver(kid);
      if (!entry) return legacyFail("legacy-decision", "unknown_key_id");
      if (entry.status === "revoked") {
        return legacyFail("legacy-decision", "key_revoked", { key_id: entry.keyId });
      }
      const nowMicros = clockMicros(options.now ?? new Date());
      if (nowMicros === null) {
        return legacyFail("legacy-decision", INVALID_CLOCK, { key_id: entry.keyId });
      }
      const clockError = keyClockError(entry, nowMicros);
      if (clockError !== null) {
        return legacyFail("legacy-decision", clockError, { key_id: entry.keyId });
      }
      if (options.keyId !== undefined && options.keyId !== entry.keyId) {
        return legacyFail("legacy-decision", "key_id_mismatch", { key_id: entry.keyId });
      }
      key = toPublicKeyObject(entry.publicKey);
    }
  }

  if (key === null && options.signatureVerifier) {
    if (!isRecord(signature) || signature.alg !== "Ed25519" || typeof signature.value !== "string") {
      return legacyUnchecked("legacy-decision", "legacy_unsigned_record", {
        receipt_sha256: receiptSha,
      });
    }
    const sigBytes = decodeBase64UrlStrict(signature.value);
    if (sigBytes === null || sigBytes.length !== 64) {
      return legacyFail("legacy-decision", "legacy_signature_invalid", {
        receipt_sha256: receiptSha,
      });
    }
    const { signature: _signature, ...unsigned } = record;
    const valid = options.signatureVerifier({
      keyId: kid ?? "",
      message: Buffer.from(canonicalizeJcs(unsigned), "utf8"),
      signature: sigBytes,
    });
    if (!valid) {
      return legacyFail("legacy-decision", "legacy_signature_invalid", {
        receipt_sha256: receiptSha,
      });
    }
    return {
      ok: true,
      reason: "ok",
      format: "legacy-decision",
      ...(kid !== undefined ? { key_id: kid } : {}),
      algorithm: "Ed25519",
      trust: "ed25519-verified",
      payload: decisionPayload(record),
      receipt_sha256: receiptSha,
      state: "verified",
    };
  }

  if (key === null) {
    if (!isRecord(signature) || signature === null) {
      return legacyUnchecked("legacy-decision", "legacy_unsigned_record", {
        receipt_sha256: receiptSha,
      });
    }
    return legacyUnchecked("legacy-decision", "legacy_key_required", {
      ...(kid !== undefined ? { key_id: kid } : {}),
      receipt_sha256: receiptSha,
    });
  }

  const result = verifyDecisionReceiptSignature(record, key);
  if (!result.ok) {
    return legacyFail("legacy-decision", "legacy_signature_invalid", {
      ...(kid !== undefined ? { key_id: kid } : {}),
      receipt_sha256: receiptSha,
      errors: result.errors,
    });
  }
  return {
    ok: true,
    reason: "ok",
    format: "legacy-decision",
    ...(kid !== undefined ? { key_id: kid } : {}),
    algorithm: "Ed25519",
    trust: "ed25519-verified",
    payload: decisionPayload(record),
    receipt_sha256: receiptSha,
    state: "verified",
  };
}

/** Recompute the legacy audit-log hash exactly as `src/safety/audit-log.ts`. */
export function auditEntryHash(entry: Record<string, unknown>): string {
  const body = JSON.stringify({
    prev: entry.prevHash,
    kind: entry.kind,
    ts: entry.ts,
    sessionId: entry.sessionId,
    payload: entry.payload,
  });
  return sha256Hex(body);
}

function looksLikeAuditEntry(record: unknown): record is AuditEntryLike {
  return (
    isRecord(record) &&
    typeof record.id === "string" &&
    typeof record.ts === "string" &&
    typeof record.kind === "string" &&
    typeof record.prevHash === "string" &&
    typeof record.hash === "string" &&
    "payload" in record
  );
}

/**
 * Verify one legacy audit-log entry's hash. The legacy log is unsigned and
 * hash-only, so a valid entry is reported as `legacy-unchecked`.
 */
export function verifyLegacyAuditEntry(entry: unknown): ReceiptVerification {
  if (!looksLikeAuditEntry(entry)) {
    return legacyFail("legacy-audit", "malformed_audit_entry");
  }
  const expected = auditEntryHash(entry);
  if (entry.hash !== expected) {
    return legacyFail("legacy-audit", "legacy_hash_mismatch");
  }
  return legacyUnchecked("legacy-audit", "unsigned_audit_record", {
    payload: cloneJson(entry),
    receipt_sha256: sha256Hex(canonicalizeJcs(entry)),
  });
}

/** Verify a legacy audit-log hash chain; valid chains stay `legacy-unchecked`. */
export function verifyLegacyAuditChain(entries: readonly unknown[]): AggregateVerification {
  if (!Array.isArray(entries)) {
    return {
      ...legacyFail("legacy-audit-chain", "malformed_audit_chain"),
      total: 0,
      integrity_ok: false,
    };
  }
  const errors: string[] = [];
  let previousHash = "GENESIS";
  let verified = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!looksLikeAuditEntry(entry)) {
      errors.push(`entry[${index}]: malformed_audit_entry`);
      previousHash = "";
      continue;
    }
    if (entry.prevHash !== previousHash) {
      errors.push(`entry[${index}]: prevHash mismatch`);
    }
    const expected = auditEntryHash(entry);
    if (entry.hash !== expected) {
      errors.push(`entry[${index}]: hash mismatch`);
    } else {
      verified += 1;
    }
    previousHash = entry.hash;
  }
  const integrityOk = errors.length === 0 && verified === entries.length;
  if (!integrityOk) {
    return {
      ok: false,
      reason: "legacy_chain_invalid",
      format: "legacy-audit-chain",
      trust: "untrusted",
      state: "failed",
      legacy_unchecked: false,
      errors,
      verified,
      total: entries.length,
      integrity_ok: false,
    };
  }
  return {
    ok: false,
    reason: "unsigned_audit_chain",
    format: "legacy-audit-chain",
    trust: "chain-only",
    state: "legacy-unchecked",
    legacy_unchecked: true,
    verified,
    total: entries.length,
    integrity_ok: true,
  };
}

/**
 * Verify a legacy evidence bundle. Uses the pinned-key bundle verifier when a
 * public key is supplied; otherwise verifies each decision receipt through the
 * resolver and reports `legacy-unchecked` when a key or checkpoint is missing.
 */
export function verifyLegacyEvidenceBundle(
  bundle: unknown,
  options: ReceiptVerifyOptions = {},
): AggregateVerification {
  if (
    !isRecord(bundle) ||
    bundle.schema !== EVIDENCE_BUNDLE_SCHEMA ||
    !Array.isArray(bundle.receipts)
  ) {
    return {
      ...legacyFail("legacy-evidence-bundle", "malformed_legacy_bundle"),
      total: 0,
    };
  }
  const receipts = bundle.receipts as unknown[];

  if (options.publicKey !== undefined) {
    const key = evidenceKeyInput(options.publicKey);
    const result = verifyBundle(bundle, key);
    if (result.ok) {
      return {
        ok: true,
        reason: "ok",
        format: "legacy-evidence-bundle",
        algorithm: "Ed25519",
        trust: "ed25519-verified",
        state: "verified",
        verified: result.verified,
        total: receipts.length,
      };
    }
    return {
      ...legacyFail("legacy-evidence-bundle", "legacy_bundle_invalid"),
      errors: result.errors.map((item) =>
        typeof item === "string" ? item : JSON.stringify(item),
      ),
      verified: result.verified,
      total: receipts.length,
    };
  }

  const results: ReceiptVerification[] = [];
  const errors: string[] = [];
  let verified = 0;
  for (let index = 0; index < receipts.length; index += 1) {
    const result = verifyLegacyDecisionReceipt(receipts[index], options);
    results.push(result);
    if (result.state === "verified") verified += 1;
    if (result.state === "failed") errors.push(`receipt[${index}]: ${result.reason}`);
  }

  let checkpointUnchecked = false;
  if (bundle.checkpoint !== undefined && bundle.checkpoint !== null) {
    const checkpoint = bundle.checkpoint as Record<string, unknown>;
    const signature = checkpoint.signature;
    const kid =
      isRecord(signature) && typeof signature.kid === "string" ? signature.kid : undefined;
    const resolver = normalizeKeyResolver(options.keyResolver);
    const entry = resolver && kid !== undefined ? resolver(kid) : null;
    if (entry && entry.status !== "revoked") {
      try {
        const key = toPublicKeyObject(entry.publicKey);
        const checkpointErrors = checkpointReceiptErrors(checkpoint, receipts, key);
        for (const error of checkpointErrors) errors.push(`checkpoint: ${error}`);
      } catch {
        errors.push("checkpoint: invalid_key");
      }
    } else {
      checkpointUnchecked = true;
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      reason: "legacy_bundle_invalid",
      format: "legacy-evidence-bundle",
      trust: "untrusted",
      state: "failed",
      errors,
      verified,
      total: receipts.length,
      results,
    };
  }
  if (checkpointUnchecked || results.some((result) => result.state !== "verified")) {
    const first = results.find((result) => result.state !== "verified");
    return {
      ok: false,
      reason: checkpointUnchecked ? "legacy_checkpoint_unchecked" : (first?.reason ?? "legacy_unchecked"),
      format: "legacy-evidence-bundle",
      ...(first?.key_id !== undefined ? { key_id: first.key_id } : {}),
      trust: "chain-only",
      state: "legacy-unchecked",
      legacy_unchecked: true,
      verified,
      total: receipts.length,
      results,
    };
  }
  return {
    ok: true,
    reason: "ok",
    format: "legacy-evidence-bundle",
    algorithm: "Ed25519",
    trust: "ed25519-verified",
    state: "verified",
    verified,
    total: receipts.length,
    results,
  };
}

function publicKeyPem(key: CryptoKeyInput): string {
  if (typeof key === "string") return key;
  const keyObject = key instanceof Uint8Array ? toPublicKeyObject(key) : key;
  return keyObject.export({ type: "spki", format: "pem" }).toString();
}

/**
 * Verify a `dirgha.lokahi-trace.v1` trace document (the format `dirgha demo`
 * writes) with the same pinned-key rules as every other receipt format.
 */
function verifyLokahiTraceRecord(
  record: Record<string, unknown>,
  options: ReceiptVerifyOptions,
): ReceiptVerification {
  const base = { format: "lokahi-trace", algorithm: "Ed25519" };
  if (options.publicKey === undefined) {
    return legacyFail("lokahi-trace", "public_key_required", { algorithm: "Ed25519" });
  }
  let result;
  try {
    result = verifyTraceDocument(
      record as unknown as TraceDocument,
      publicKeyPem(options.publicKey),
    );
  } catch {
    return legacyFail("lokahi-trace", "malformed_public_key", { algorithm: "Ed25519" });
  }
  if (!result.valid) {
    return legacyFail("lokahi-trace", result.reason ?? "invalid", base);
  }
  return {
    ok: true,
    reason: "ok",
    ...base,
    trust: "ed25519-verified",
    state: "verified",
  };
}

/** Dispatch any supported record shape to the right verifier. */
export function verifyAnyReceipt(
  record: unknown,
  options: ReceiptVerifyOptions = {},
): AggregateVerification {
  if (isRecord(record)) {
    if (record.schema === RECEIPT_SCHEMA) {
      return verifyReceipt(record, options);
    }
    if (record.schemaVersion === TRACE_SCHEMA_VERSION) {
      return verifyLokahiTraceRecord(record, options);
    }
    if (record.schema === DECISION_RECEIPT_SCHEMA) {
      return verifyLegacyDecisionReceipt(record, options);
    }
    if (record.schema === EVIDENCE_BUNDLE_SCHEMA && Array.isArray(record.receipts)) {
      return verifyLegacyEvidenceBundle(record, options);
    }
    if (record.schema === CHAIN_ENTRY_SCHEMA) {
      return legacyFail("chain-entry", "use_verify_ledger");
    }
    if (detectFormat(record) !== "unknown") {
      return verifyReceipt(record, options);
    }
    if (looksLikeAuditEntry(record)) {
      return verifyLegacyAuditEntry(record);
    }
  }
  return legacyFail("unknown", "unknown_format");
}

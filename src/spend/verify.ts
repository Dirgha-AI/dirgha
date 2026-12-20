/**
 * Shared Spend Authority — offline verifier.
 *
 * Pure, network-free verification of an exported spend ledger bundle:
 * Ed25519 signatures on receipts and audit events, hash chains on entries and
 * audit events, envelope policy hashes, state-machine consistency, and cap
 * conservation. A valid signature proves integrity and authorship, not that
 * the underlying metered work was performed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import {
  auditCore,
  computeAuditHash,
  computeEntryHash,
  expectedIssuerFor,
  verifySpendSignature,
} from "./crypto.ts";
import {
  DAY_BUCKET_RE,
  computePolicyVersionHash,
  computeReserveKey,
  isNonEmptyString,
  isPositiveSafeInt,
  isRecord,
  isScopeKind,
  isSpendCurrency,
  safeAdd,
  validateActionDigest,
} from "./policy.ts";
import {
  SPEND_EXPORT_SCHEMA,
  SPEND_RECEIPT_SCHEMA,
  type EnvelopeStatus,
  type EntryKind,
  type ReceiptKind,
  type ReservationStatus,
  type SpendEnvelope,
  type SpendEntry,
  type SpendReceipt,
  type SpendReservation,
  type SpendVerificationResult,
} from "./types.ts";

function nullableStr(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isStatus(value: unknown): value is ReservationStatus {
  return value === "in_flight" || value === "committed" || value === "released";
}

function isEntryKind(value: unknown): value is EntryKind {
  return value === "reserve" || value === "commit" || value === "release";
}

function isReceiptKind(value: unknown): value is ReceiptKind {
  return value === "reserve" || value === "commit" || value === "release";
}

function validateEnvelopeShape(raw: unknown, errors: string[]): SpendEnvelope | null {
  if (!isRecord(raw)) {
    errors.push("envelope: not an object");
    return null;
  }
  const label = `envelope ${typeof raw.id === "string" ? raw.id : "?"}`;
  const before = errors.length;
  if (!isNonEmptyString(raw.id)) errors.push(`${label}: invalid id`);
  if (!isNonEmptyString(raw.workspaceId)) errors.push(`${label}: invalid workspaceId`);
  const rawScope = raw.scope;
  if (!isRecord(rawScope) || !isScopeKind(rawScope.kind) || !isNonEmptyString(rawScope.id)) {
    errors.push(`${label}: invalid scope`);
  }
  if (!isSpendCurrency(raw.currency)) errors.push(`${label}: invalid currency`);
  for (const key of ["perTxCap", "dayCap", "lifetimeCap", "cumulativeCap"] as const) {
    if (!isPositiveSafeInt(raw[key])) errors.push(`${label}: ${key} must be a positive safe integer`);
  }
  if (!isIsoDate(raw.createdAt)) errors.push(`${label}: invalid createdAt`);
  if (raw.status !== "active" && raw.status !== "revoked") errors.push(`${label}: invalid status`);
  const allowlist = raw.payeeAllowlist;
  if (
    allowlist !== null &&
    (!Array.isArray(allowlist) || allowlist.some((entry) => !isNonEmptyString(entry)))
  ) {
    errors.push(`${label}: invalid payeeAllowlist`);
  }
  if (raw.expiresAt !== null && !isIsoDate(raw.expiresAt)) errors.push(`${label}: invalid expiresAt`);
  if (raw.metadata !== null && !isRecord(raw.metadata)) errors.push(`${label}: invalid metadata`);
  if (!isNonEmptyString(raw.policyVersionHash)) errors.push(`${label}: missing policyVersionHash`);
  if (errors.length !== before) return null;
  const scope = raw.scope as { kind: SpendEnvelope["scope"]["kind"]; id: string };
  const envelope: SpendEnvelope = {
    id: raw.id as string,
    workspaceId: raw.workspaceId as string,
    scope: { kind: scope.kind, id: scope.id },
    currency: raw.currency as SpendEnvelope["currency"],
    perTxCap: raw.perTxCap as number,
    dayCap: raw.dayCap as number,
    lifetimeCap: raw.lifetimeCap as number,
    cumulativeCap: raw.cumulativeCap as number,
    payeeAllowlist: allowlist === null ? null : [...(allowlist as string[])],
    expiresAt: (raw.expiresAt as string | null) ?? null,
    policyVersionHash: raw.policyVersionHash as string,
    status: raw.status as EnvelopeStatus,
    createdAt: raw.createdAt as string,
    metadata: (raw.metadata as Record<string, unknown> | null) ?? null,
  };
  let expectedHash: string;
  try {
    expectedHash = computePolicyVersionHash({
      workspaceId: envelope.workspaceId,
      scope: envelope.scope,
      currency: envelope.currency,
      perTxCap: envelope.perTxCap,
      dayCap: envelope.dayCap,
      lifetimeCap: envelope.lifetimeCap,
      cumulativeCap: envelope.cumulativeCap,
      payeeAllowlist: envelope.payeeAllowlist,
      expiresAt: envelope.expiresAt,
    });
  } catch {
    errors.push(`${label}: policy cannot be canonicalized`);
    return null;
  }
  if (expectedHash !== envelope.policyVersionHash) {
    errors.push(`${label}: policyVersionHash mismatch`);
    return null;
  }
  return envelope;
}

function validateReservationShape(raw: unknown, errors: string[]): SpendReservation | null {
  if (!isRecord(raw)) {
    errors.push("reservation: not an object");
    return null;
  }
  const label = `reservation ${typeof raw.id === "string" ? raw.id : "?"}`;
  const before = errors.length;
  if (!isNonEmptyString(raw.id)) errors.push(`${label}: invalid id`);
  if (!isNonEmptyString(raw.envelopeId)) errors.push(`${label}: invalid envelopeId`);
  if (!isNonEmptyString(raw.idempotencyKey)) errors.push(`${label}: invalid idempotencyKey`);
  if (!isNonEmptyString(raw.reserveKey)) errors.push(`${label}: invalid reserveKey`);
  if (!isNonEmptyString(raw.actionId)) errors.push(`${label}: invalid actionId`);
  if (!validateActionDigest(raw.actionDigest)) errors.push(`${label}: invalid actionDigest`);
  if (!isPositiveSafeInt(raw.amount)) errors.push(`${label}: amount must be positive safe integer`);
  if (!isSpendCurrency(raw.currency)) errors.push(`${label}: invalid currency`);
  for (const key of ["payee", "purpose", "settlementRef", "txHash", "releaseReason", "committedAt", "releasedAt"]) {
    if (nullableStr(raw[key]) === undefined) errors.push(`${label}: ${key} must be string or null`);
  }
  if (!isStatus(raw.status)) errors.push(`${label}: invalid status`);
  if (typeof raw.dayBucket !== "string" || !DAY_BUCKET_RE.test(raw.dayBucket)) {
    errors.push(`${label}: invalid dayBucket`);
  }
  if (!isIsoDate(raw.createdAt)) errors.push(`${label}: invalid createdAt`);
  if (!isIsoDate(raw.updatedAt)) errors.push(`${label}: invalid updatedAt`);
  if (errors.length !== before) return null;
  const reservation: SpendReservation = {
    id: raw.id as string,
    envelopeId: raw.envelopeId as string,
    idempotencyKey: raw.idempotencyKey as string,
    reserveKey: raw.reserveKey as string,
    actionId: raw.actionId as string,
    actionDigest: raw.actionDigest as string,
    amount: raw.amount as number,
    currency: raw.currency as SpendReservation["currency"],
    payee: raw.payee as string | null,
    purpose: raw.purpose as string | null,
    status: raw.status as ReservationStatus,
    dayBucket: raw.dayBucket as string,
    createdAt: raw.createdAt as string,
    updatedAt: raw.updatedAt as string,
    settlementRef: raw.settlementRef as string | null,
    txHash: raw.txHash as string | null,
    releaseReason: raw.releaseReason as string | null,
    committedAt: raw.committedAt as string | null,
    releasedAt: raw.releasedAt as string | null,
  };
  if (reservation.reserveKey !== computeReserveKey(reservation.actionDigest, reservation.idempotencyKey)) {
    errors.push(`${label}: reserveKey mismatch`);
    return null;
  }
  if (reservation.status === "in_flight") {
    if (
      reservation.settlementRef !== null ||
      reservation.txHash !== null ||
      reservation.releaseReason !== null ||
      reservation.committedAt !== null ||
      reservation.releasedAt !== null
    ) {
      errors.push(`${label}: in_flight reservation carries terminal fields`);
      return null;
    }
  } else if (reservation.status === "committed") {
    if (
      !isNonEmptyString(reservation.settlementRef) ||
      !isIsoDate(reservation.committedAt) ||
      reservation.releaseReason !== null ||
      reservation.releasedAt !== null
    ) {
      errors.push(`${label}: committed reservation state inconsistent`);
      return null;
    }
  } else if (reservation.status === "released") {
    if (
      !isNonEmptyString(reservation.releaseReason) ||
      !isIsoDate(reservation.releasedAt) ||
      reservation.settlementRef !== null ||
      reservation.txHash !== null ||
      reservation.committedAt !== null
    ) {
      errors.push(`${label}: released reservation state inconsistent`);
      return null;
    }
  }
  return reservation;
}

function validateEntryShape(raw: unknown, errors: string[], expectedSeq: number): SpendEntry | null {
  if (!isRecord(raw)) {
    errors.push(`entry ${expectedSeq}: not an object`);
    return null;
  }
  const label = `entry ${expectedSeq}`;
  const before = errors.length;
  if (raw.seq !== expectedSeq) errors.push(`${label}: seq out of order`);
  if (!isNonEmptyString(raw.id)) errors.push(`${label}: invalid id`);
  if (!isNonEmptyString(raw.envelopeId)) errors.push(`${label}: invalid envelopeId`);
  if (!isNonEmptyString(raw.reservationId)) errors.push(`${label}: invalid reservationId`);
  if (!isEntryKind(raw.kind)) errors.push(`${label}: invalid kind`);
  if (!isPositiveSafeInt(raw.amount)) errors.push(`${label}: invalid amount`);
  if (!isSpendCurrency(raw.currency)) errors.push(`${label}: invalid currency`);
  if (typeof raw.dayBucket !== "string" || !DAY_BUCKET_RE.test(raw.dayBucket)) {
    errors.push(`${label}: invalid dayBucket`);
  }
  if (!isIsoDate(raw.at)) errors.push(`${label}: invalid at`);
  if (typeof raw.prevHash !== "string") errors.push(`${label}: invalid prevHash`);
  if (typeof raw.hash !== "string") errors.push(`${label}: invalid hash`);
  if (errors.length !== before) return null;
  return {
    seq: raw.seq as number,
    id: raw.id as string,
    envelopeId: raw.envelopeId as string,
    reservationId: raw.reservationId as string,
    kind: raw.kind as EntryKind,
    amount: raw.amount as number,
    currency: raw.currency as SpendEntry["currency"],
    dayBucket: raw.dayBucket as string,
    at: raw.at as string,
    prevHash: raw.prevHash as string,
    hash: raw.hash as string,
  };
}

function validateReceiptShape(raw: unknown, errors: string[]): SpendReceipt | null {
  if (!isRecord(raw)) {
    errors.push("receipt: not an object");
    return null;
  }
  const label = `receipt ${typeof raw.receiptId === "string" ? raw.receiptId : "?"}`;
  const before = errors.length;
  if (raw.schema !== SPEND_RECEIPT_SCHEMA) errors.push(`${label}: unsupported schema`);
  if (!isNonEmptyString(raw.receiptId)) errors.push(`${label}: invalid receiptId`);
  if (!isReceiptKind(raw.kind)) errors.push(`${label}: invalid kind`);
  if (!isNonEmptyString(raw.envelopeId)) errors.push(`${label}: invalid envelopeId`);
  if (!isNonEmptyString(raw.reservationId)) errors.push(`${label}: invalid reservationId`);
  if (!isNonEmptyString(raw.actionId)) errors.push(`${label}: invalid actionId`);
  if (!validateActionDigest(raw.actionDigest)) errors.push(`${label}: invalid actionDigest`);
  if (!isPositiveSafeInt(raw.amount)) errors.push(`${label}: invalid amount`);
  if (!isSpendCurrency(raw.currency)) errors.push(`${label}: invalid currency`);
  for (const key of ["payee", "purpose", "settlementRef", "txHash", "releaseReason"]) {
    if (nullableStr(raw[key]) === undefined) errors.push(`${label}: ${key} must be string or null`);
  }
  if (typeof raw.dayBucket !== "string" || !DAY_BUCKET_RE.test(raw.dayBucket)) {
    errors.push(`${label}: invalid dayBucket`);
  }
  if (!isStatus(raw.status)) errors.push(`${label}: invalid status`);
  if (!isNonEmptyString(raw.policyVersionHash)) errors.push(`${label}: invalid policyVersionHash`);
  if (!isRecord(raw.ledger) || !isPositiveSafeInt(raw.ledger.entrySeq) || !isNonEmptyString(raw.ledger.entryHash)) {
    errors.push(`${label}: invalid ledger reference`);
  }
  if (!isIsoDate(raw.issuedAt)) errors.push(`${label}: invalid issuedAt`);
  if (!isNonEmptyString(raw.issuer)) errors.push(`${label}: invalid issuer`);
  if (errors.length !== before) return null;
  return raw as unknown as SpendReceipt;
}

export function verifySpendExport(
  bundle: unknown,
  publicKeyPem: string | KeyObject,
): SpendVerificationResult {
  const errors: string[] = [];
  const result = (): SpendVerificationResult => ({
    ok: errors.length === 0,
    errors,
    verified: {
      envelopes: Array.isArray((bundle as Record<string, unknown> | null)?.envelopes)
        ? ((bundle as Record<string, unknown>).envelopes as unknown[]).length
        : 0,
      reservations: Array.isArray((bundle as Record<string, unknown> | null)?.reservations)
        ? ((bundle as Record<string, unknown>).reservations as unknown[]).length
        : 0,
      entries: Array.isArray((bundle as Record<string, unknown> | null)?.entries)
        ? ((bundle as Record<string, unknown>).entries as unknown[]).length
        : 0,
      receipts: Array.isArray((bundle as Record<string, unknown> | null)?.receipts)
        ? ((bundle as Record<string, unknown>).receipts as unknown[]).length
        : 0,
      audit: Array.isArray((bundle as Record<string, unknown> | null)?.audit)
        ? ((bundle as Record<string, unknown>).audit as unknown[]).length
        : 0,
    },
  });

  if (!isRecord(bundle)) {
    errors.push("export bundle must be an object");
    return result();
  }
  if (bundle.schema !== SPEND_EXPORT_SCHEMA) {
    errors.push("unsupported export schema");
    return result();
  }
  let expectedIssuer: string;
  try {
    expectedIssuer = expectedIssuerFor(publicKeyPem);
  } catch (error) {
    errors.push(`invalid public key: ${error instanceof Error ? error.message : String(error)}`);
    return result();
  }
  for (const key of ["envelopes", "reservations", "entries", "receipts", "audit"] as const) {
    if (!Array.isArray(bundle[key])) {
      errors.push(`export field ${key} must be an array`);
      return result();
    }
  }
  const rawEnvelopes = bundle.envelopes as unknown[];
  const rawReservations = bundle.reservations as unknown[];
  const rawEntries = bundle.entries as unknown[];
  const rawReceipts = bundle.receipts as unknown[];
  const rawAudit = bundle.audit as unknown[];

  // ── Envelopes ──────────────────────────────────────────────────────────
  const envelopes = new Map<string, SpendEnvelope>();
  for (const raw of rawEnvelopes) {
    const envelope = validateEnvelopeShape(raw, errors);
    if (!envelope) continue;
    if (envelopes.has(envelope.id)) {
      errors.push(`duplicate envelope id ${envelope.id}`);
      continue;
    }
    envelopes.set(envelope.id, envelope);
  }

  // ── Reservations ───────────────────────────────────────────────────────
  const reservations = new Map<string, SpendReservation>();
  const envelopeIdempotency = new Set<string>();
  const reserveKeys = new Set<string>();
  for (const raw of rawReservations) {
    const reservation = validateReservationShape(raw, errors);
    if (!reservation) continue;
    if (reservations.has(reservation.id)) {
      errors.push(`duplicate reservation id ${reservation.id}`);
      continue;
    }
    const envelope = envelopes.get(reservation.envelopeId);
    if (!envelope) {
      errors.push(`reservation ${reservation.id}: unknown envelope ${reservation.envelopeId}`);
      continue;
    }
    if (reservation.currency !== envelope.currency) {
      errors.push(`reservation ${reservation.id}: currency mismatch with envelope`);
    }
    if (reservation.amount > envelope.perTxCap) {
      errors.push(`reservation ${reservation.id}: amount exceeds perTxCap`);
    }
    const idemKey = `${reservation.envelopeId}\u0000${reservation.idempotencyKey}`;
    if (envelopeIdempotency.has(idemKey)) {
      errors.push(`reservation ${reservation.id}: duplicate (envelopeId, idempotencyKey)`);
    }
    envelopeIdempotency.add(idemKey);
    if (reserveKeys.has(reservation.reserveKey)) {
      errors.push(`reservation ${reservation.id}: duplicate reserveKey`);
    }
    reserveKeys.add(reservation.reserveKey);
    reservations.set(reservation.id, reservation);
  }

  // ── Entries (hash chain) ───────────────────────────────────────────────
  const entriesBySeq = new Map<number, SpendEntry>();
  const entriesByKey = new Map<string, SpendEntry>();
  const entryIds = new Set<string>();
  let prevEntryHash = "GENESIS";
  for (let index = 0; index < rawEntries.length; index += 1) {
    const entry = validateEntryShape(rawEntries[index], errors, index + 1);
    if (!entry) continue;
    if (entryIds.has(entry.id)) errors.push(`entry ${entry.seq}: duplicate id ${entry.id}`);
    entryIds.add(entry.id);
    if (entry.prevHash !== prevEntryHash) {
      errors.push(`entry ${entry.seq}: prevHash chain broken`);
    }
    const expectedHash = computeEntryHash({
      seq: entry.seq,
      id: entry.id,
      envelopeId: entry.envelopeId,
      reservationId: entry.reservationId,
      kind: entry.kind,
      amount: entry.amount,
      currency: entry.currency,
      dayBucket: entry.dayBucket,
      at: entry.at,
      prevHash: entry.prevHash,
    });
    if (expectedHash !== entry.hash) {
      errors.push(`entry ${entry.seq}: hash mismatch`);
    }
    prevEntryHash = entry.hash;
    entriesBySeq.set(entry.seq, entry);
    const reservation = reservations.get(entry.reservationId);
    if (!reservation) {
      errors.push(`entry ${entry.seq}: unknown reservation ${entry.reservationId}`);
      continue;
    }
    if (entry.envelopeId !== reservation.envelopeId) {
      errors.push(`entry ${entry.seq}: envelope mismatch with reservation`);
    }
    if (entry.amount !== reservation.amount) {
      errors.push(`entry ${entry.seq}: amount mismatch with reservation`);
    }
    if (entry.currency !== reservation.currency) {
      errors.push(`entry ${entry.seq}: currency mismatch with reservation`);
    }
    if (entry.dayBucket !== reservation.dayBucket) {
      errors.push(`entry ${entry.seq}: dayBucket mismatch with reservation`);
    }
    const key = `${entry.reservationId}:${entry.kind}`;
    if (entriesByKey.has(key)) {
      errors.push(`entry ${entry.seq}: duplicate ${entry.kind} entry for reservation`);
    }
    entriesByKey.set(key, entry);
  }
  for (const reservation of reservations.values()) {
    const reserveEntry = entriesByKey.get(`${reservation.id}:reserve`);
    if (!reserveEntry) errors.push(`reservation ${reservation.id}: missing reserve entry`);
    if (reservation.status === "committed" && !entriesByKey.get(`${reservation.id}:commit`)) {
      errors.push(`reservation ${reservation.id}: missing commit entry`);
    }
    if (reservation.status === "released" && !entriesByKey.get(`${reservation.id}:release`)) {
      errors.push(`reservation ${reservation.id}: missing release entry`);
    }
    if (reservation.status !== "committed" && entriesByKey.has(`${reservation.id}:commit`)) {
      errors.push(`reservation ${reservation.id}: unexpected commit entry`);
    }
    if (reservation.status !== "released" && entriesByKey.has(`${reservation.id}:release`)) {
      errors.push(`reservation ${reservation.id}: unexpected release entry`);
    }
  }
  for (const entry of entriesBySeq.values()) {
    if (!entriesByKey.has(`${entry.reservationId}:${entry.kind}`)) {
      errors.push(`entry ${entry.seq}: orphaned reservation reference`);
    }
  }

  // ── Receipts ───────────────────────────────────────────────────────────
  const receiptsById = new Map<string, SpendReceipt>();
  const receiptsByKey = new Map<string, SpendReceipt>();
  for (const raw of rawReceipts) {
    const receipt = validateReceiptShape(raw, errors);
    if (!receipt) continue;
    if (receiptsById.has(receipt.receiptId)) {
      errors.push(`duplicate receipt id ${receipt.receiptId}`);
      continue;
    }
    receiptsById.set(receipt.receiptId, receipt);
    const label = `receipt ${receipt.receiptId}`;
    const { issuer, signature, ...payload } = receipt;
    const cryptoErrors = verifySpendSignature(
      payload as unknown as Record<string, unknown>,
      issuer,
      signature,
      publicKeyPem,
      expectedIssuer,
      label,
    );
    errors.push(...cryptoErrors);
    const key = `${receipt.reservationId}:${receipt.kind}`;
    if (receiptsByKey.has(key)) {
      errors.push(`${label}: duplicate ${receipt.kind} receipt for reservation`);
    }
    receiptsByKey.set(key, receipt);

    const reservation = reservations.get(receipt.reservationId);
    if (!reservation) {
      errors.push(`${label}: unknown reservation ${receipt.reservationId}`);
      continue;
    }
    const envelope = envelopes.get(reservation.envelopeId);
    if (receipt.envelopeId !== reservation.envelopeId) errors.push(`${label}: envelopeId mismatch`);
    if (receipt.actionId !== reservation.actionId) errors.push(`${label}: actionId mismatch`);
    if (receipt.actionDigest !== reservation.actionDigest) errors.push(`${label}: actionDigest mismatch`);
    if (receipt.amount !== reservation.amount) errors.push(`${label}: amount mismatch`);
    if (receipt.currency !== reservation.currency) errors.push(`${label}: currency mismatch`);
    if (receipt.payee !== reservation.payee) errors.push(`${label}: payee mismatch`);
    if (receipt.purpose !== reservation.purpose) errors.push(`${label}: purpose mismatch`);
    if (receipt.dayBucket !== reservation.dayBucket) errors.push(`${label}: dayBucket mismatch`);
    // Policy-version binding is checked after the audit chain is verified so
    // receipts issued before an approved cap raise still verify against the
    // envelope's historical policy version.
    if (receipt.kind === "reserve" && receipt.status !== "in_flight") {
      errors.push(`${label}: reserve receipt status invalid`);
    }
    if (receipt.kind === "commit") {
      if (receipt.status !== "committed") errors.push(`${label}: commit receipt status invalid`);
      if (receipt.settlementRef !== reservation.settlementRef) errors.push(`${label}: settlementRef mismatch`);
      if (receipt.txHash !== reservation.txHash) errors.push(`${label}: txHash mismatch`);
    }
    if (receipt.kind === "release") {
      if (receipt.status !== "released") errors.push(`${label}: release receipt status invalid`);
      if (receipt.releaseReason !== reservation.releaseReason) errors.push(`${label}: releaseReason mismatch`);
    }
    const entry = entriesByKey.get(`${receipt.reservationId}:${receipt.kind}`);
    if (!entry) {
      errors.push(`${label}: missing referenced entry`);
    } else if (receipt.ledger.entrySeq !== entry.seq || receipt.ledger.entryHash !== entry.hash) {
      errors.push(`${label}: ledger reference mismatch`);
    }
  }
  for (const reservation of reservations.values()) {
    if (!receiptsByKey.has(`${reservation.id}:reserve`)) {
      errors.push(`reservation ${reservation.id}: missing reserve receipt`);
    }
    if (reservation.status === "committed" && !receiptsByKey.has(`${reservation.id}:commit`)) {
      errors.push(`reservation ${reservation.id}: missing commit receipt`);
    }
    if (reservation.status === "released" && !receiptsByKey.has(`${reservation.id}:release`)) {
      errors.push(`reservation ${reservation.id}: missing release receipt`);
    }
    if (reservation.status !== "committed" && receiptsByKey.has(`${reservation.id}:commit`)) {
      errors.push(`reservation ${reservation.id}: unexpected commit receipt`);
    }
    if (reservation.status !== "released" && receiptsByKey.has(`${reservation.id}:release`)) {
      errors.push(`reservation ${reservation.id}: unexpected release receipt`);
    }
  }

  // ── Audit chain (signed) ───────────────────────────────────────────────
  const auditIds = new Set<string>();
  const auditByKey = new Map<string, Record<string, unknown>>();
  const envelopeStates = new Map<
    string,
    { perTxCap: number; dayCap: number; lifetimeCap: number; cumulativeCap: number; policyVersionHash: string }
  >();
  const envelopePolicyHistory = new Map<string, Set<string>>();
  const creationAudit = new Map<string, Record<string, unknown>>();
  const policyHashFor = (envelope: SpendEnvelope, caps: {
    perTxCap: number;
    dayCap: number;
    lifetimeCap: number;
    cumulativeCap: number;
  }): string =>
    computePolicyVersionHash({
      workspaceId: envelope.workspaceId,
      scope: envelope.scope,
      currency: envelope.currency,
      perTxCap: caps.perTxCap,
      dayCap: caps.dayCap,
      lifetimeCap: caps.lifetimeCap,
      cumulativeCap: caps.cumulativeCap,
      payeeAllowlist: envelope.payeeAllowlist,
      expiresAt: envelope.expiresAt,
    });
  const readCaps = (
    raw: unknown,
  ): { perTxCap: number; dayCap: number; lifetimeCap: number; cumulativeCap: number } | null => {
    if (!isRecord(raw)) return null;
    if (
      !isPositiveSafeInt(raw.perTxCap) ||
      !isPositiveSafeInt(raw.dayCap) ||
      !isPositiveSafeInt(raw.lifetimeCap) ||
      !isPositiveSafeInt(raw.cumulativeCap)
    ) {
      return null;
    }
    return {
      perTxCap: raw.perTxCap,
      dayCap: raw.dayCap,
      lifetimeCap: raw.lifetimeCap,
      cumulativeCap: raw.cumulativeCap,
    };
  };
  let prevAuditHash = "GENESIS";
  for (let index = 0; index < rawAudit.length; index += 1) {
    const raw = rawAudit[index];
    const label = `audit ${index + 1}`;
    if (!isRecord(raw)) {
      errors.push(`${label}: not an object`);
      continue;
    }
    const before = errors.length;
    if (raw.seq !== index + 1) errors.push(`${label}: seq out of order`);
    if (!isNonEmptyString(raw.id)) errors.push(`${label}: invalid id`);
    if (!isIsoDate(raw.at)) errors.push(`${label}: invalid at`);
    if (!isNonEmptyString(raw.kind)) errors.push(`${label}: invalid kind`);
    if (nullableStr(raw.envelopeId) === undefined) errors.push(`${label}: invalid envelopeId`);
    if (nullableStr(raw.reservationId) === undefined) errors.push(`${label}: invalid reservationId`);
    if (!isRecord(raw.data)) errors.push(`${label}: invalid data`);
    if (typeof raw.prevHash !== "string") errors.push(`${label}: invalid prevHash`);
    if (typeof raw.hash !== "string") errors.push(`${label}: invalid hash`);
    if (!isNonEmptyString(raw.issuer)) errors.push(`${label}: invalid issuer`);
    if (!isRecord(raw.signature)) errors.push(`${label}: invalid signature`);
    if (errors.length !== before) continue;
    const event = raw as unknown as {
      seq: number;
      id: string;
      at: string;
      kind: string;
      envelopeId: string | null;
      reservationId: string | null;
      data: Record<string, unknown>;
      prevHash: string;
      hash: string;
      issuer: string;
      signature: unknown;
    };
    if (auditIds.has(event.id)) errors.push(`${label}: duplicate id ${event.id}`);
    auditIds.add(event.id);
    if (event.prevHash !== prevAuditHash) errors.push(`${label}: prevHash chain broken`);
    const core = auditCore({
      seq: event.seq,
      id: event.id,
      at: event.at,
      kind: event.kind,
      envelopeId: event.envelopeId,
      reservationId: event.reservationId,
      data: event.data,
      prevHash: event.prevHash,
    });
    const expectedHash = computeAuditHash({
      seq: event.seq,
      id: event.id,
      at: event.at,
      kind: event.kind,
      envelopeId: event.envelopeId,
      reservationId: event.reservationId,
      data: event.data,
      prevHash: event.prevHash,
    });
    if (expectedHash !== event.hash) errors.push(`${label}: hash mismatch`);
    const cryptoErrors = verifySpendSignature(
      { ...core, hash: event.hash },
      event.issuer,
      event.signature,
      publicKeyPem,
      expectedIssuer,
      label,
    );
    errors.push(...cryptoErrors);
    prevAuditHash = event.hash;
    if (event.kind !== "envelope.caps_updated") {
      const key = `${event.kind}:${event.envelopeId ?? ""}:${event.reservationId ?? ""}`;
      if (auditByKey.has(key)) errors.push(`${label}: duplicate ${event.kind} event`);
      auditByKey.set(key, event.data);
    }
    if (event.envelopeId !== null && !envelopes.has(event.envelopeId)) {
      errors.push(`${label}: unknown envelope ${event.envelopeId}`);
    }
    if (event.reservationId !== null && !reservations.has(event.reservationId)) {
      errors.push(`${label}: unknown reservation ${event.reservationId}`);
    }
    const allowedKinds = [
      "envelope.created",
      "envelope.caps_updated",
      "reservation.reserved",
      "reservation.committed",
      "reservation.released",
    ];
    if (!allowedKinds.includes(event.kind)) {
      errors.push(`${label}: unknown audit kind ${event.kind}`);
      continue;
    }
    if (event.kind === "envelope.created" && event.envelopeId !== null) {
      const envelope = envelopes.get(event.envelopeId);
      if (!envelope) continue;
      creationAudit.set(event.envelopeId, event.data);
      const caps = readCaps(event.data);
      if (!caps) {
        errors.push(`${label}: invalid envelope caps in creation event`);
        continue;
      }
      let expectedHash: string;
      try {
        expectedHash = policyHashFor(envelope, caps);
      } catch {
        errors.push(`${label}: creation policy cannot be canonicalized`);
        continue;
      }
      if (event.data.policyVersionHash !== expectedHash) {
        errors.push(`${label}: creation audit policyVersionHash mismatch`);
      }
      envelopeStates.set(event.envelopeId, { ...caps, policyVersionHash: expectedHash });
      const history = envelopePolicyHistory.get(event.envelopeId) ?? new Set<string>();
      history.add(expectedHash);
      envelopePolicyHistory.set(event.envelopeId, history);
    }
    if (event.kind === "envelope.caps_updated" && event.envelopeId !== null) {
      const envelope = envelopes.get(event.envelopeId);
      if (!envelope) continue;
      const current = envelopeStates.get(event.envelopeId);
      if (!current) {
        errors.push(`${label}: caps update before envelope creation event`);
        continue;
      }
      if (!isNonEmptyString(event.data.reason)) errors.push(`${label}: caps update missing reason`);
      if (event.data.approvalId !== null && event.data.approvalId !== undefined && !isNonEmptyString(event.data.approvalId)) {
        errors.push(`${label}: caps update invalid approvalId`);
      }
      const previous = readCaps(event.data.previous);
      const next = readCaps(event.data.next);
      if (!previous || !next) {
        errors.push(`${label}: caps update invalid previous/next caps`);
        continue;
      }
      if (
        previous.perTxCap !== current.perTxCap ||
        previous.dayCap !== current.dayCap ||
        previous.lifetimeCap !== current.lifetimeCap ||
        previous.cumulativeCap !== current.cumulativeCap
      ) {
        errors.push(`${label}: caps update previous caps do not match current state`);
      }
      let previousHash: string;
      let nextHash: string;
      try {
        previousHash = policyHashFor(envelope, previous);
        nextHash = policyHashFor(envelope, next);
      } catch {
        errors.push(`${label}: caps update policy cannot be canonicalized`);
        continue;
      }
      if (previousHash !== current.policyVersionHash) {
        errors.push(`${label}: caps update previous policyVersionHash mismatch`);
      }
      const prevData = isRecord(event.data.previous) ? event.data.previous.policyVersionHash : undefined;
      const nextData = isRecord(event.data.next) ? event.data.next.policyVersionHash : undefined;
      if (prevData !== previousHash) errors.push(`${label}: caps update previous.policyVersionHash mismatch`);
      if (nextData !== nextHash) errors.push(`${label}: caps update next.policyVersionHash mismatch`);
      envelopeStates.set(event.envelopeId, { ...next, policyVersionHash: nextHash });
      const history = envelopePolicyHistory.get(event.envelopeId) ?? new Set<string>();
      history.add(nextHash);
      envelopePolicyHistory.set(event.envelopeId, history);
    }
  }
  for (const envelope of envelopes.values()) {
    const created = creationAudit.get(envelope.id);
    if (!created) {
      errors.push(`envelope ${envelope.id}: missing creation audit event`);
      continue;
    }
    const metadata: Record<string, unknown> = {
      envelopeId: envelope.id,
      workspaceId: envelope.workspaceId,
      scopeKind: envelope.scope.kind,
      scopeId: envelope.scope.id,
      currency: envelope.currency,
      payeeAllowlist: envelope.payeeAllowlist,
      expiresAt: envelope.expiresAt,
    };
    for (const [key, value] of Object.entries(metadata)) {
      if (JSON.stringify(created[key]) !== JSON.stringify(value)) {
        errors.push(`envelope ${envelope.id}: creation audit mismatch on ${key}`);
      }
    }
    const state = envelopeStates.get(envelope.id);
    if (!state) {
      errors.push(`envelope ${envelope.id}: missing valid creation audit event`);
      continue;
    }
    const expected: Record<string, unknown> = {
      perTxCap: envelope.perTxCap,
      dayCap: envelope.dayCap,
      lifetimeCap: envelope.lifetimeCap,
      cumulativeCap: envelope.cumulativeCap,
      policyVersionHash: envelope.policyVersionHash,
    };
    for (const [key, value] of Object.entries(expected)) {
      if (JSON.stringify(state[key as keyof typeof state]) !== JSON.stringify(value)) {
        errors.push(`envelope ${envelope.id}: creation audit mismatch on ${key}`);
      }
    }
    const history = envelopePolicyHistory.get(envelope.id) ?? new Set<string>();
    history.add(envelope.policyVersionHash);
    envelopePolicyHistory.set(envelope.id, history);
  }
  // Receipts must be bound to a policy version the envelope actually had, and
  // all receipts for one reservation share the version it was authorized under.
  for (const receipt of receiptsByKey.values()) {
    const envelope = envelopes.get(receipt.envelopeId);
    if (!envelope) continue;
    const history = envelopePolicyHistory.get(envelope.id);
    if (!history || !history.has(receipt.policyVersionHash)) {
      errors.push(`receipt ${receipt.receiptId}: policyVersionHash mismatch`);
    }
    const reserveReceipt = receiptsByKey.get(`${receipt.reservationId}:reserve`);
    if (reserveReceipt && reserveReceipt.policyVersionHash !== receipt.policyVersionHash) {
      errors.push(`receipt ${receipt.receiptId}: policyVersionHash differs from reserve receipt`);
    }
  }
  for (const reservation of reservations.values()) {
    const reserved = auditByKey.get(`reservation.reserved:${reservation.envelopeId}:${reservation.id}`);
    if (!reserved) {
      errors.push(`reservation ${reservation.id}: missing reserved audit event`);
    } else {
      const reserveEntry = entriesByKey.get(`${reservation.id}:reserve`);
      const checks: Array<[string, unknown]> = [
        ["envelopeId", reservation.envelopeId],
        ["reservationId", reservation.id],
        ["amount", reservation.amount],
        ["currency", reservation.currency],
        ["dayBucket", reservation.dayBucket],
        ["actionId", reservation.actionId],
        ["actionDigest", reservation.actionDigest],
        ["idempotencyKey", reservation.idempotencyKey],
        ["reserveKey", reservation.reserveKey],
        ["payee", reservation.payee],
        ["purpose", reservation.purpose],
        ["entrySeq", reserveEntry?.seq],
        ["entryHash", reserveEntry?.hash],
      ];
      for (const [key, value] of checks) {
        if (JSON.stringify(reserved[key]) !== JSON.stringify(value)) {
          errors.push(`reservation ${reservation.id}: reserved audit mismatch on ${key}`);
        }
      }
    }
    if (reservation.status === "committed") {
      const committed = auditByKey.get(`reservation.committed:${reservation.envelopeId}:${reservation.id}`);
      const commitEntry = entriesByKey.get(`${reservation.id}:commit`);
      if (!committed) {
        errors.push(`reservation ${reservation.id}: missing committed audit event`);
      } else {
        for (const [key, value] of [
          ["settlementRef", reservation.settlementRef],
          ["txHash", reservation.txHash],
          ["entrySeq", commitEntry?.seq],
          ["entryHash", commitEntry?.hash],
        ] as Array<[string, unknown]>) {
          if (JSON.stringify(committed[key]) !== JSON.stringify(value)) {
            errors.push(`reservation ${reservation.id}: committed audit mismatch on ${key}`);
          }
        }
      }
    }
    if (reservation.status === "released") {
      const released = auditByKey.get(`reservation.released:${reservation.envelopeId}:${reservation.id}`);
      const releaseEntry = entriesByKey.get(`${reservation.id}:release`);
      if (!released) {
        errors.push(`reservation ${reservation.id}: missing released audit event`);
      } else {
        for (const [key, value] of [
          ["reason", reservation.releaseReason],
          ["entrySeq", releaseEntry?.seq],
          ["entryHash", releaseEntry?.hash],
        ] as Array<[string, unknown]>) {
          if (JSON.stringify(released[key]) !== JSON.stringify(value)) {
            errors.push(`reservation ${reservation.id}: released audit mismatch on ${key}`);
          }
        }
      }
    }
  }

  // ── Conservation ───────────────────────────────────────────────────────
  for (const envelope of envelopes.values()) {
    const rows = [...reservations.values()].filter((reservation) => reservation.envelopeId === envelope.id);
    let reserved = 0;
    let spent = 0;
    let released = 0;
    const dayTotals = new Map<string, number>();
    for (const reservation of rows) {
      if (!isPositiveSafeInt(reservation.amount)) {
        errors.push(`envelope ${envelope.id}: non-positive reservation amount`);
        continue;
      }
      if (reservation.status === "in_flight") {
        const next = safeAdd(reserved, reservation.amount);
        if (next === null) errors.push(`envelope ${envelope.id}: reserved sum overflow`);
        else reserved = next;
      } else if (reservation.status === "committed") {
        const next = safeAdd(spent, reservation.amount);
        if (next === null) errors.push(`envelope ${envelope.id}: spent sum overflow`);
        else spent = next;
      } else if (reservation.status === "released") {
        const next = safeAdd(released, reservation.amount);
        if (next === null) errors.push(`envelope ${envelope.id}: released sum overflow`);
        else released = next;
      }
      if (reservation.status !== "released") {
        const current = dayTotals.get(reservation.dayBucket) ?? 0;
        const next = safeAdd(current, reservation.amount);
        if (next === null) errors.push(`envelope ${envelope.id}: day sum overflow`);
        else dayTotals.set(reservation.dayBucket, next);
      }
      if (reservation.amount > envelope.perTxCap) {
        errors.push(`envelope ${envelope.id}: reservation exceeds perTxCap`);
      }
    }
    const lifetimeUsed = safeAdd(reserved, spent);
    if (lifetimeUsed === null) {
      errors.push(`envelope ${envelope.id}: lifetime sum overflow`);
    } else if (lifetimeUsed > envelope.lifetimeCap) {
      errors.push(`envelope ${envelope.id}: reserved + spent exceeds lifetimeCap`);
    }
    const cumulativeUsed = safeAdd(lifetimeUsed ?? 0, released);
    if (cumulativeUsed === null) {
      errors.push(`envelope ${envelope.id}: cumulative sum overflow`);
    } else if (cumulativeUsed > envelope.cumulativeCap) {
      errors.push(`envelope ${envelope.id}: cumulative usage exceeds cumulativeCap`);
    }
    for (const [bucket, total] of dayTotals) {
      if (total > envelope.dayCap) {
        errors.push(`envelope ${envelope.id}: day ${bucket} usage exceeds dayCap`);
      }
    }
  }

  return result();
}

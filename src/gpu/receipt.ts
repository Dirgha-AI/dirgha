/**
 * gpu/receipt.ts — per-job, offline-verifiable GPU receipts.
 *
 * This module deliberately reuses the receipt primitives that already ship in
 * `src/safety/lokahi-crypto.ts`: RFC 8785 (JCS) canonicalization, SHA-256 and
 * Ed25519 signing/verification on Node's built-in `node:crypto`. Nothing about
 * the wire format is re-invented here.
 *
 * A receipt binds: job id, spec digest, provider and offer id, benchmark
 * digest, start/end, metering, cost, outcome and completion. `hash` is the
 * SHA-256 of the canonical body, and the receipt is signed with Ed25519, so a
 * single altered byte fails verification. A preempted job gets a *partial*
 * receipt: what completed, what was lost, and billing for the completed
 * portion only.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../safety/lokahi-crypto.js";

export const GPU_RECEIPT_SCHEMA_VERSION = "dirgha.gpu-receipt.v1" as const;

export type GpuReceiptOutcome = "completed" | "preempted" | "failed";

export interface GpuReceiptMetering {
  unit: "gpu-seconds";
  gpuSeconds: number;
  billableGpuSeconds: number;
  tokensProcessed: number;
}

export interface GpuReceiptCost {
  currency: "USD";
  quotedUsd: number;
  actualUsd: number;
}

export interface GpuReceiptCompletion {
  completedUnits: string[];
  lostUnits: string[];
  partial: boolean;
}

export interface GpuJobReceipt {
  schemaVersion: typeof GPU_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  jobId: string;
  specDigest: string;
  providerId: string;
  offerId: string;
  benchmarkDigest: string;
  startedAt: string;
  endedAt: string;
  metering: GpuReceiptMetering;
  cost: GpuReceiptCost;
  outcome: GpuReceiptOutcome;
  completion: GpuReceiptCompletion;
  /** SHA-256 over the canonical body (everything except hash/signature). */
  hash: string;
  signature_algorithm?: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed bytes. Absent on legacy receipts. */
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

type ReceiptPayload = Omit<
  GpuJobReceipt,
  "hash" | "signature" | "signature_algorithm" | "alg" | "signer_key_fingerprint"
>;

export interface GpuReceiptInput {
  jobId: string;
  specDigest: string;
  providerId: string;
  offerId: string;
  benchmarkDigest: string;
  startedAt: string;
  endedAt: string;
  gpuSeconds: number;
  billableGpuSeconds: number;
  tokensProcessed: number;
  quotedUsd: number;
  actualUsd: number;
  outcome: GpuReceiptOutcome;
  completedUnits: string[];
  lostUnits: string[];
}

export interface GpuReceiptVerification {
  valid: boolean;
  hashValid: boolean;
  /** `null` when the receipt carries no signature at all. */
  signatureValid: boolean | null;
  signed: boolean;
  reason?: string;
}

const HEX64_RE = /^[a-f0-9]{64}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const RECEIPT_FIELDS = new Set([
  "schemaVersion",
  "receiptId",
  "jobId",
  "specDigest",
  "providerId",
  "offerId",
  "benchmarkDigest",
  "startedAt",
  "endedAt",
  "metering",
  "cost",
  "outcome",
  "completion",
  "hash",
  "signature_algorithm",
  "alg",
  "signer_key_fingerprint",
  "signature",
]);

const METERING_FIELDS = new Set([
  "unit",
  "gpuSeconds",
  "billableGpuSeconds",
  "tokensProcessed",
]);

const COST_FIELDS = new Set(["currency", "quotedUsd", "actualUsd"]);
const COMPLETION_FIELDS = new Set(["completedUnits", "lostUnits", "partial"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * The exact bytes that are hashed and signed. Keeping this in one function is
 * what stops build and verify from drifting apart.
 */
function payloadOf(source: ReceiptPayload | GpuJobReceipt): ReceiptPayload {
  return {
    schemaVersion: source.schemaVersion,
    receiptId: source.receiptId,
    jobId: source.jobId,
    specDigest: source.specDigest,
    providerId: source.providerId,
    offerId: source.offerId,
    benchmarkDigest: source.benchmarkDigest,
    startedAt: source.startedAt,
    endedAt: source.endedAt,
    metering: {
      unit: source.metering.unit,
      gpuSeconds: source.metering.gpuSeconds,
      billableGpuSeconds: source.metering.billableGpuSeconds,
      tokensProcessed: source.metering.tokensProcessed,
    },
    cost: {
      currency: source.cost.currency,
      quotedUsd: source.cost.quotedUsd,
      actualUsd: source.cost.actualUsd,
    },
    outcome: source.outcome,
    completion: {
      completedUnits: [...source.completion.completedUnits],
      lostUnits: [...source.completion.lostUnits],
      partial: source.completion.partial,
    },
  };
}

/** SHA-256 over the canonical payload; the one hash a receipt carries. */
export function gpuReceiptHash(source: ReceiptPayload | GpuJobReceipt): string {
  return sha256Hex(canonicalizeJcs(payloadOf(source) as unknown as Record<string, unknown>));
}

/**
 * Commercial invariants. Returns a refusal reason, or `null` when consistent.
 * A preempted receipt must say what completed *and* what was lost and must
 * bill strictly less than the metered total.
 */
function inspectPayload(payload: ReceiptPayload): string | null {
  if (!["completed", "preempted", "failed"].includes(payload.outcome)) {
    return `outcome_invalid:${String(payload.outcome)}`;
  }
  if (payload.metering.unit !== "gpu-seconds") return "metering_unit_invalid";
  if (payload.cost.currency !== "USD") return "cost_currency_invalid";

  for (const value of [
    payload.metering.gpuSeconds,
    payload.metering.billableGpuSeconds,
    payload.metering.tokensProcessed,
    payload.cost.quotedUsd,
    payload.cost.actualUsd,
  ]) {
    if (!isFiniteNonNegative(value)) return "metering_value_invalid";
  }
  if (payload.metering.billableGpuSeconds > payload.metering.gpuSeconds) {
    return "billable_exceeds_metered";
  }

  const startedMs = Date.parse(payload.startedAt);
  const endedMs = Date.parse(payload.endedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs) || endedMs < startedMs) {
    return "receipt_timestamps_invalid";
  }

  const partial = payload.completion.lostUnits.length > 0;
  if (payload.completion.partial !== partial) return "partial_flag_inconsistent";

  if (payload.outcome === "completed") {
    if (payload.completion.lostUnits.length > 0) return "completed_receipt_has_lost_units";
    if (payload.metering.billableGpuSeconds !== payload.metering.gpuSeconds) {
      return "completed_receipt_not_fully_billed";
    }
  }
  if (payload.outcome === "preempted") {
    if (payload.completion.completedUnits.length === 0) return "preempted_receipt_has_no_completed_work";
    if (payload.completion.lostUnits.length === 0) return "preempted_receipt_has_no_lost_work";
    if (payload.metering.billableGpuSeconds >= payload.metering.gpuSeconds) {
      return "preempted_receipt_billed_in_full";
    }
  }
  return null;
}

/**
 * Build a receipt. With a signing key the receipt is Ed25519-signed over the
 * canonical body; without one it is hash-only. The commercial invariants are
 * enforced here, so an inconsistent receipt is never produced.
 */
export function buildGpuReceipt(
  input: GpuReceiptInput,
  opts: { privateKeyPem?: string } = {},
): GpuJobReceipt {
  const body = {
    schemaVersion: GPU_RECEIPT_SCHEMA_VERSION,
    receiptId: `gpu-receipt-${sha256Hex(
      canonicalizeJcs({
        jobId: input.jobId,
        endedAt: input.endedAt,
        outcome: input.outcome,
      }),
    ).slice(0, 24)}`,
    jobId: input.jobId,
    specDigest: input.specDigest,
    providerId: input.providerId,
    offerId: input.offerId,
    benchmarkDigest: input.benchmarkDigest,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    metering: {
      unit: "gpu-seconds",
      gpuSeconds: input.gpuSeconds,
      billableGpuSeconds: input.billableGpuSeconds,
      tokensProcessed: input.tokensProcessed,
    },
    cost: {
      currency: "USD",
      quotedUsd: input.quotedUsd,
      actualUsd: input.actualUsd,
    },
    outcome: input.outcome,
    completion: {
      completedUnits: [...input.completedUnits],
      lostUnits: [...input.lostUnits],
      partial: input.lostUnits.length > 0,
    },
  } as ReceiptPayload;

  const problem = inspectPayload(body);
  if (problem) throw new Error(`invalid_gpu_receipt:${problem}`);

  const receipt: GpuJobReceipt = { ...body, hash: gpuReceiptHash(body) };
  if (!opts.privateKeyPem) return receipt;

  return signManifestEd25519(
    receipt as unknown as Record<string, unknown>,
    opts.privateKeyPem,
  ).signedManifest as unknown as GpuJobReceipt;
}

function rejected(reason: string, hashValid = false): GpuReceiptVerification {
  return { valid: false, hashValid, signatureValid: null, signed: false, reason };
}

/**
 * Verify a receipt offline. The hash is always recomputed; a signature, when
 * present, must verify against the supplied public key and is never skipped.
 */
export function verifyGpuReceipt(
  input: unknown,
  publicKeyPem?: string,
): GpuReceiptVerification {
  if (!isRecord(input)) return rejected("receipt_not_object");

  for (const key of Object.keys(input)) {
    if (!RECEIPT_FIELDS.has(key)) return rejected(`receipt_unknown_field:${key}`);
  }

  if (input.schemaVersion !== GPU_RECEIPT_SCHEMA_VERSION) {
    return rejected(`receipt_schema_unsupported:${String(input.schemaVersion)}`);
  }
  if (
    typeof input.receiptId !== "string" ||
    typeof input.jobId !== "string" ||
    typeof input.specDigest !== "string" ||
    typeof input.providerId !== "string" ||
    typeof input.offerId !== "string" ||
    typeof input.benchmarkDigest !== "string" ||
    typeof input.startedAt !== "string" ||
    typeof input.endedAt !== "string" ||
    typeof input.outcome !== "string"
  ) {
    return rejected("receipt_field_invalid");
  }
  if (!HEX64_RE.test(String(input.hash))) return rejected("receipt_hash_invalid");

  if (!isRecord(input.metering) || !isRecord(input.cost) || !isRecord(input.completion)) {
    return rejected("receipt_structure_invalid");
  }
  for (const key of Object.keys(input.metering)) {
    if (!METERING_FIELDS.has(key)) return rejected(`metering_unknown_field:${key}`);
  }
  for (const key of Object.keys(input.cost)) {
    if (!COST_FIELDS.has(key)) return rejected(`cost_unknown_field:${key}`);
  }
  for (const key of Object.keys(input.completion)) {
    if (!COMPLETION_FIELDS.has(key)) return rejected(`completion_unknown_field:${key}`);
  }
  if (
    !isFiniteNonNegative(input.metering.gpuSeconds) ||
    !isFiniteNonNegative(input.metering.billableGpuSeconds) ||
    !isFiniteNonNegative(input.metering.tokensProcessed) ||
    !isFiniteNonNegative(input.cost.quotedUsd) ||
    !isFiniteNonNegative(input.cost.actualUsd)
  ) {
    return rejected("receipt_number_invalid");
  }
  if (
    !isStringArray(input.completion.completedUnits) ||
    !isStringArray(input.completion.lostUnits) ||
    typeof input.completion.partial !== "boolean"
  ) {
    return rejected("completion_invalid");
  }
  if (
    !ISO_DATETIME_RE.test(String(input.startedAt)) ||
    !ISO_DATETIME_RE.test(String(input.endedAt))
  ) {
    return rejected("receipt_timestamps_invalid");
  }
  if (String(input.specDigest).length === 0) return rejected("spec_digest_missing");
  if (typeof input.metering.unit !== "string" || input.metering.unit !== "gpu-seconds") {
    return rejected("metering_unit_invalid");
  }
  if (typeof input.cost.currency !== "string" || input.cost.currency !== "USD") {
    return rejected("cost_currency_invalid");
  }

  const receipt = input as unknown as GpuJobReceipt;
  const expectedHash = gpuReceiptHash(receipt);
  if (expectedHash !== receipt.hash) {
    return {
      valid: false,
      hashValid: false,
      signatureValid: null,
      signed: typeof receipt.signature === "string",
      reason: "hash_mismatch",
    };
  }

  const problem = inspectPayload(payloadOf(receipt));
  if (problem) {
    return { valid: false, hashValid: true, signatureValid: null, signed: false, reason: problem };
  }

  const signed = typeof receipt.signature === "string";
  if (!signed) {
    return { valid: true, hashValid: true, signatureValid: null, signed: false };
  }

  if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) {
    return {
      valid: false,
      hashValid: true,
      signatureValid: false,
      signed: true,
      reason: "public_key_required",
    };
  }

  const signature = verifyManifestEd25519(
    receipt as unknown as Record<string, unknown>,
    publicKeyPem,
  );
  if (!signature.valid) {
    return {
      valid: false,
      hashValid: true,
      signatureValid: false,
      signed: true,
      reason: `signature_invalid:${signature.reason ?? "verification_failed"}`,
    };
  }

  return { valid: true, hashValid: true, signatureValid: true, signed: true };
}

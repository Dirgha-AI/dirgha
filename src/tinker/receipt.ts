/**
 * tinker/receipt.ts — per-recipe, offline-verifiable artifact receipts.
 *
 * This module reuses the receipt primitives that already ship in
 * `src/safety/lokahi-crypto.ts` (RFC 8785 JCS, SHA-256, Ed25519 on
 * `node:crypto`) — the same primitives `src/gpu/receipt.ts` builds on —
 * rather than inventing a wire format.
 *
 * A receipt binds: recipe digest, derived GPU job digest, base-model
 * revision digest, dataset digest, provider/offer, the benchmark digest
 * that admitted the offer, the claimed artifact digest, the fake-provider
 * stamp, the training-log digest, eval results per metric, quoted vs
 * actual cost with the estimate range kept labelled as an estimate, and
 * the outcome. `hash` is SHA-256 over the canonical body; with a signing
 * key the receipt is Ed25519-signed, so a single altered byte — or an
 * altered body re-hashed without the key — fails verification offline.
 *
 * The stamp is part of the verified body: a fake artifact whose stamp is
 * removed or replaced cannot pass as a real run, even re-hashed and
 * re-signed, because verification checks the stamp itself.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
  signManifestEd25519,
  verifyManifestEd25519,
} from "../safety/lokahi-crypto.js";
import { roundUsd } from "../gpu/cost-ledger.js";
import {
  FAKE_TRAINING_PROVIDER_STAMP,
  type EvalMetricResult,
  type TrainerArgs,
} from "./fake-provider.js";
import { KILN_PROVIDER_ID, isKilnLiveStamp } from "./kiln-provider.js";

export const TINKER_RECEIPT_SCHEMA_VERSION = "dirgha.tinker-receipt.v1" as const;

export interface TinkerCostEstimate {
  kind: "estimate";
  basis: "estimated_gpu_hours_x_offer_price";
  lowUsd: number;
  highUsd: number;
  priceUsdPerGpuHour: number;
  gpuHoursLow: number;
  gpuHoursHigh: number;
}

export interface TinkerReceiptCost {
  currency: "USD";
  /** The high estimate the spend-cap check admitted. An estimate, not a measurement. */
  quotedUsd: number;
  actualUsd: number;
  deltaUsd: number;
  estimate: TinkerCostEstimate;
}

export interface TinkerJobReceipt {
  schemaVersion: typeof TINKER_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  recipeDigest: string;
  jobSpecDigest: string;
  baseModelRevisionDigest: string;
  datasetDigest: string;
  /** Capacity provider named by the admitted offer. */
  providerId: string;
  /** Training provider that produced the artifact (`fake` or `kiln`). */
  trainingProviderId: string;
  offerId: string;
  benchmarkDigest: string;
  /** `synthetic-fake-provider` or a live `kiln-trl-<version>` stamp. */
  stamp: string;
  artifactDigest: string;
  trainingLogDigest: string;
  evalResults: EvalMetricResult[];
  /** Effective trainer arguments the run used (resolved by train_sft.py, not TRL defaults). */
  trainerArgs?: TrainerArgs;
  cost: TinkerReceiptCost;
  outcome: "completed";
  startedAt: string;
  endedAt: string;
  /** SHA-256 over the canonical body (everything except hash/signature). */
  hash: string;
  signature_algorithm?: "RFC8785-Ed25519";
  /** Signature algorithm identifier, inside the signed bytes. Absent on legacy receipts. */
  alg?: "ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

type ReceiptPayload = Omit<
  TinkerJobReceipt,
  "hash" | "signature" | "signature_algorithm" | "alg" | "signer_key_fingerprint"
>;

export interface TinkerReceiptInput {
  recipeDigest: string;
  jobSpecDigest: string;
  baseModelRevisionDigest: string;
  datasetDigest: string;
  providerId: string;
  trainingProviderId: string;
  offerId: string;
  benchmarkDigest: string;
  stamp: string;
  artifactDigest: string;
  trainingLogDigest: string;
  evalResults: EvalMetricResult[];
  trainerArgs?: TrainerArgs;
  cost: TinkerReceiptCost;
  outcome: "completed";
  startedAt: string;
  endedAt: string;
}

export interface TinkerReceiptVerification {
  valid: boolean;
  hashValid: boolean;
  /** `null` when the receipt carries no signature at all. */
  signatureValid: boolean | null;
  signed: boolean;
  reason?: string;
}

const HEX64_RE = /^[a-f0-9]{64}$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

const RECEIPT_FIELDS = new Set([
  "schemaVersion",
  "receiptId",
  "recipeDigest",
  "jobSpecDigest",
  "baseModelRevisionDigest",
  "datasetDigest",
  "providerId",
  "trainingProviderId",
  "offerId",
  "benchmarkDigest",
  "stamp",
  "artifactDigest",
  "trainingLogDigest",
  "evalResults",
  "trainerArgs",
  "cost",
  "outcome",
  "startedAt",
  "endedAt",
  "hash",
  "signature_algorithm",
  "alg",
  "signer_key_fingerprint",
  "signature",
]);

const EVAL_RESULT_FIELDS = new Set(["metric", "value"]);
const COST_FIELDS = new Set(["currency", "quotedUsd", "actualUsd", "deltaUsd", "estimate"]);
const ESTIMATE_FIELDS = new Set([
  "kind",
  "basis",
  "lowUsd",
  "highUsd",
  "priceUsdPerGpuHour",
  "gpuHoursLow",
  "gpuHoursHigh",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The exact bytes that are hashed and signed. Keeping this in one function
 * is what stops build and verify from drifting apart.
 */
function payloadOf(source: ReceiptPayload | TinkerJobReceipt): ReceiptPayload {
  return {
    schemaVersion: source.schemaVersion,
    receiptId: source.receiptId,
    recipeDigest: source.recipeDigest,
    jobSpecDigest: source.jobSpecDigest,
    baseModelRevisionDigest: source.baseModelRevisionDigest,
    datasetDigest: source.datasetDigest,
    providerId: source.providerId,
    trainingProviderId: source.trainingProviderId,
    offerId: source.offerId,
    benchmarkDigest: source.benchmarkDigest,
    stamp: source.stamp,
    artifactDigest: source.artifactDigest,
    trainingLogDigest: source.trainingLogDigest,
    evalResults: source.evalResults.map((r) => ({ metric: r.metric, value: r.value })),
    ...(source.trainerArgs ? { trainerArgs: { ...source.trainerArgs } } : {}),
    cost: {
      currency: source.cost.currency,
      quotedUsd: source.cost.quotedUsd,
      actualUsd: source.cost.actualUsd,
      deltaUsd: source.cost.deltaUsd,
      estimate: { ...source.cost.estimate },
    },
    outcome: source.outcome,
    startedAt: source.startedAt,
    endedAt: source.endedAt,
  };
}

/** SHA-256 over the canonical payload; the one hash a receipt carries. */
export function tinkerReceiptHash(
  source: ReceiptPayload | TinkerJobReceipt,
): string {
  return sha256Hex(canonicalizeJcs(payloadOf(source) as unknown as Record<string, unknown>));
}

/**
 * Commercial invariants. Returns a refusal reason, or `null` when
 * consistent. The delta must be exactly actual minus quoted, and the
 * estimate range must stay labelled and ordered.
 */
function inspectPayload(payload: ReceiptPayload): string | null {
  if (payload.outcome !== "completed") return `outcome_invalid:${String(payload.outcome)}`;
  if (payload.cost.currency !== "USD") return "cost_currency_invalid";
  if (payload.cost.estimate.kind !== "estimate") return "estimate_kind_invalid";
  if (payload.cost.estimate.basis !== "estimated_gpu_hours_x_offer_price") {
    return "estimate_basis_invalid";
  }
  for (const value of [
    payload.cost.quotedUsd,
    payload.cost.actualUsd,
    payload.cost.deltaUsd,
    payload.cost.estimate.lowUsd,
    payload.cost.estimate.highUsd,
    payload.cost.estimate.priceUsdPerGpuHour,
    payload.cost.estimate.gpuHoursLow,
    payload.cost.estimate.gpuHoursHigh,
  ]) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "cost_number_invalid";
  }
  for (const value of [
    payload.cost.quotedUsd,
    payload.cost.actualUsd,
    payload.cost.estimate.lowUsd,
    payload.cost.estimate.highUsd,
    payload.cost.estimate.priceUsdPerGpuHour,
    payload.cost.estimate.gpuHoursLow,
    payload.cost.estimate.gpuHoursHigh,
  ]) {
    if (value < 0) return "cost_number_invalid";
  }
  if (payload.cost.deltaUsd !== roundUsd(payload.cost.actualUsd - payload.cost.quotedUsd)) {
    return "cost_delta_inconsistent";
  }
  if (
    payload.cost.estimate.lowUsd > payload.cost.estimate.highUsd ||
    payload.cost.estimate.gpuHoursLow > payload.cost.estimate.gpuHoursHigh
  ) {
    return "estimate_range_inverted";
  }
  if (payload.cost.quotedUsd !== payload.cost.estimate.highUsd) {
    return "quoted_not_high_estimate";
  }
  const startedMs = Date.parse(payload.startedAt);
  const endedMs = Date.parse(payload.endedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs) || endedMs < startedMs) {
    return "receipt_timestamps_invalid";
  }
  if (!Array.isArray(payload.evalResults) || payload.evalResults.length === 0) {
    return "eval_results_missing";
  }
  for (const result of payload.evalResults) {
    if (
      !isRecord(result) ||
      typeof result.metric !== "string" ||
      !isFiniteNonNegative(result.value)
    ) {
      return "eval_result_invalid";
    }
  }
  return null;
}

/**
 * Build a receipt. With a signing key the receipt is Ed25519-signed over
 * the canonical body; without one it is hash-only. The commercial
 * invariants are enforced here, so an inconsistent receipt is never
 * produced. The signature fields come from `signManifestEd25519`, whose
 * signed body is the canonical payload plus algorithm/fingerprint — the
 * receipt verifier recomputes the same body.
 */
export function buildTinkerReceipt(
  input: TinkerReceiptInput,
  opts: { privateKeyPem?: string } = {},
): TinkerJobReceipt {
  const body: ReceiptPayload = {
    schemaVersion: TINKER_RECEIPT_SCHEMA_VERSION,
    receiptId: `tinker-receipt-${sha256Hex(
      canonicalizeJcs({
        recipeDigest: input.recipeDigest,
        jobSpecDigest: input.jobSpecDigest,
        artifactDigest: input.artifactDigest,
      } as unknown as Record<string, unknown>),
    ).slice(0, 24)}`,
    recipeDigest: input.recipeDigest,
    jobSpecDigest: input.jobSpecDigest,
    baseModelRevisionDigest: input.baseModelRevisionDigest,
    datasetDigest: input.datasetDigest,
    providerId: input.providerId,
    trainingProviderId: input.trainingProviderId,
    offerId: input.offerId,
    benchmarkDigest: input.benchmarkDigest,
    stamp: input.stamp,
    artifactDigest: input.artifactDigest,
    trainingLogDigest: input.trainingLogDigest,
    evalResults: input.evalResults.map((r) => ({ metric: r.metric, value: r.value })),
    ...(input.trainerArgs ? { trainerArgs: { ...input.trainerArgs } } : {}),
    cost: {
      currency: input.cost.currency,
      quotedUsd: input.cost.quotedUsd,
      actualUsd: input.cost.actualUsd,
      deltaUsd: input.cost.deltaUsd,
      estimate: { ...input.cost.estimate },
    },
    outcome: input.outcome,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
  };

  const problem = inspectPayload(body);
  if (problem) throw new Error(`invalid_tinker_receipt:${problem}`);

  const receipt: TinkerJobReceipt = { ...body, hash: tinkerReceiptHash(body) };
  if (!opts.privateKeyPem) return receipt;

  return signManifestEd25519(
    receipt as unknown as Record<string, unknown>,
    opts.privateKeyPem,
  ).signedManifest as unknown as TinkerJobReceipt;
}

function rejected(reason: string, hashValid = false): TinkerReceiptVerification {
  return { valid: false, hashValid, signatureValid: null, signed: false, reason };
}

/**
 * Verify a receipt offline. No network is touched. The stamp is checked
 * before anything else can pass: in this milestone every artifact is fake,
 * so a receipt without the `synthetic-fake-provider` stamp (or naming a
 * different provider than the fake one) is refused by name. The hash is
 * always recomputed; a signature, when present, must verify against the
 * supplied public key and is never skipped.
 */
export function verifyTinkerReceipt(
  input: unknown,
  publicKeyPem?: string,
): TinkerReceiptVerification {
  if (!isRecord(input)) return rejected("receipt_not_object");

  for (const key of Object.keys(input)) {
    if (!RECEIPT_FIELDS.has(key)) return rejected(`receipt_unknown_field:${key}`);
  }

  if (input.schemaVersion !== TINKER_RECEIPT_SCHEMA_VERSION) {
    return rejected(`receipt_schema_unsupported:${String(input.schemaVersion)}`);
  }
  for (const field of [
    "receiptId",
    "recipeDigest",
    "jobSpecDigest",
    "baseModelRevisionDigest",
    "datasetDigest",
    "providerId",
    "trainingProviderId",
    "offerId",
    "benchmarkDigest",
    "stamp",
    "artifactDigest",
    "trainingLogDigest",
    "outcome",
    "startedAt",
    "endedAt",
  ] as const) {
    if (typeof input[field] !== "string" || String(input[field]).length === 0) {
      return rejected(`receipt_field_invalid:${field}`);
    }
  }
  if (!HEX64_RE.test(String(input.recipeDigest))) return rejected("recipe_digest_invalid");
  if (!HEX64_RE.test(String(input.jobSpecDigest))) return rejected("job_spec_digest_invalid");
  if (!HEX64_RE.test(String(input.trainingLogDigest))) {
    return rejected("training_log_digest_invalid");
  }
  if (!DIGEST_RE.test(String(input.baseModelRevisionDigest))) {
    return rejected("base_model_digest_invalid");
  }
  if (!DIGEST_RE.test(String(input.datasetDigest))) return rejected("dataset_digest_invalid");
  if (!DIGEST_RE.test(String(input.artifactDigest))) return rejected("artifact_digest_invalid");
  if (!DIGEST_RE.test(String(input.benchmarkDigest))) return rejected("benchmark_digest_invalid");
  if (typeof input.hash !== "string" || !HEX64_RE.test(String(input.hash))) {
    return rejected("receipt_hash_invalid");
  }

  if (!Array.isArray(input.evalResults)) return rejected("eval_results_invalid");
  for (const result of input.evalResults) {
    if (!isRecord(result)) return rejected("eval_result_invalid");
    for (const key of Object.keys(result)) {
      if (!EVAL_RESULT_FIELDS.has(key)) return rejected(`eval_result_unknown_field:${key}`);
    }
    if (typeof result.metric !== "string" || !isFiniteNonNegative(result.value)) {
      return rejected("eval_result_invalid");
    }
  }

  if (input.trainerArgs !== undefined) {
    if (!isRecord(input.trainerArgs)) return rejected("trainer_args_invalid");
    for (const value of Object.values(input.trainerArgs)) {
      if (
        !(
          value === null ||
          typeof value === "string" ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))
        )
      ) {
        return rejected("trainer_args_invalid");
      }
    }
  }

  if (!isRecord(input.cost) || !isRecord(input.cost.estimate)) {
    return rejected("cost_structure_invalid");
  }
  for (const key of Object.keys(input.cost)) {
    if (!COST_FIELDS.has(key)) return rejected(`cost_unknown_field:${key}`);
  }
  for (const key of Object.keys(input.cost.estimate)) {
    if (!ESTIMATE_FIELDS.has(key)) return rejected(`estimate_unknown_field:${key}`);
  }

  if (!ISO_DATETIME_RE.test(String(input.startedAt)) || !ISO_DATETIME_RE.test(String(input.endedAt))) {
    return rejected("receipt_timestamps_invalid");
  }

  // The stamp check is what stops a fake artifact passing as a real run,
  // and a live stamp must belong to the live provider it names.
  const stamp = String(input.stamp);
  const trainingProviderId = String(input.trainingProviderId);
  if (stamp === FAKE_TRAINING_PROVIDER_STAMP) {
    if (trainingProviderId !== "fake") {
      return rejected(`fake_stamp_provider_mismatch:${trainingProviderId}`);
    }
  } else if (isKilnLiveStamp(stamp)) {
    if (trainingProviderId !== KILN_PROVIDER_ID) {
      return rejected(`kiln_stamp_provider_mismatch:${trainingProviderId}`);
    }
  } else {
    return rejected(`fake_stamp_invalid:${stamp}`);
  }

  const receipt = input as unknown as TinkerJobReceipt;
  const expectedHash = tinkerReceiptHash(receipt);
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

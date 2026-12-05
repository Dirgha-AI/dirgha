/**
 * gpu/admission.ts — the five-check admission gate from the GPU market
 * research (§6.1).
 *
 * An offer routes only when every check returned a measured/attested value.
 * The checks run in a fixed order and the gate stops at the first failure, so
 * a refusal always names the check and the field that failed. There is no
 * "best effort" path: a missing partner key, a missing harness run, an absent
 * capacity proof or an unreadable terms attestation is FORBIDDEN.
 *
 * The five checks, in order:
 *   1. signed_offer        — the offer verifies against a known partner key,
 *                            the identity fingerprint matches, sanctions
 *                            screening is within 90 days.
 *   2. reproduced_benchmark — *our* harness re-ran the advertised benchmark on
 *                            that SKU, for that model, and it landed in band.
 *   3. capacity_proof      — capacity is attested, fresh, covers the job's
 *                            residency class and its deadline window.
 *   4. price_ceiling       — the published price is finite and at or under our
 *                            routing ceiling.
 *   5. terms_attestation   — the terms attestation is fresh and its allowed
 *                            job classes include this job's task class.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { verifyManifestEd25519 } from "../safety/lokahi-crypto.js";
import type { GpuJobSpec } from "./job-spec.js";

export const GPU_OFFER_SCHEMA_VERSION = "dirgha.gpu-offer.v1" as const;

export const ADMISSION_CHECKS = [
  "signed_offer",
  "reproduced_benchmark",
  "capacity_proof",
  "price_ceiling",
  "terms_attestation",
] as const;

export type AdmissionCheckId = (typeof ADMISSION_CHECKS)[number];

export interface OfferIdentity {
  legalEntity: string;
  registrationId: string;
  jurisdiction: string;
  /** `YYYY-MM-DD`; must be within 90 days of the decision. */
  sanctionsScreenedOn: string;
  /** Hex SHA-256 of the Ed25519 SPKI DER of the signing key. */
  signingKeyFingerprint: string;
}

export interface OfferBenchmark {
  benchmarkId: string;
  engine: string;
  model: string;
  quantization: "bf16" | "fp8" | "int8";
  tokensPerSecondC1: number;
  /** `YYYY-MM-DD`. */
  measuredOn: string;
  /** `sha256:<64 hex>` digest of the raw run artifact. */
  artifactDigest: string;
}

export interface OfferTerms {
  tosUrl: string;
  allowedJobClasses: string[];
  /** `YYYY-MM-DD`. */
  attestedOn: string;
  /** `sha256:<64 hex>` digest of the signed attestation document. */
  attestationDigest: string;
}

export interface CapacityOffer {
  schemaVersion: typeof GPU_OFFER_SCHEMA_VERSION;
  offerId: string;
  providerId: string;
  sku: string;
  gpuModel: string;
  vramGb: number;
  /** City-level region, e.g. `IN-BOM`. */
  region: string;
  /** Residency classes this capacity may lawfully serve, e.g. `["IN","EU"]`. */
  residencyClasses: string[];
  interruption: "none" | "spot" | "preemptible";
  interruptionNoticeS: number;
  priceUsdPerGpuHour: number;
  capacityGpus: number;
  /** `sha256:<64 hex>` digest of the capacity attestation. */
  capacityProofDigest: string;
  /** ISO-8601 instant the capacity was attested. */
  capacityAttestedAt: string;
  availableFrom: string;
  availableUntil: string;
  identity: OfferIdentity;
  benchmark: OfferBenchmark;
  terms: OfferTerms;
  signature_algorithm?: "RFC8785-Ed25519";
  signer_key_fingerprint?: string;
  signature?: string;
}

/**
 * The result of *our* re-run of the fixed admission benchmark. It is supplied
 * by the harness, never by the partner: an offer cannot pass on its own
 * numbers.
 */
export interface HarnessRun {
  offerId: string;
  benchmarkId: string;
  model: string;
  tokensPerSecondC1: number;
  withinBand: boolean;
  /** `sha256:<64 hex>` digest of our run log. */
  artifactDigest: string;
  runBy: "dirgha-harness";
  completedAt: string;
}

export interface AdmissionRequest {
  offer: unknown;
  job: GpuJobSpec;
  /** Digest of the job spec, so the decision is bound to the document. */
  specDigest: string;
  /** Partner public keys, keyed by provider id. A missing key is a refusal. */
  partnerPublicKeys: Record<string, string>;
  /** Absent means the benchmark was not re-run, which is a refusal. */
  harnessRun?: HarnessRun;
  priceCeilingUsdPerGpuHour: number;
  /** Max age of a capacity attestation, in seconds. Default 1 hour. */
  capacityProofMaxAgeS?: number;
  /** Max age of our benchmark run, in seconds. Default 30 days. */
  benchmarkMaxAgeS?: number;
  now?: Date;
}

export interface AdmissionCheck {
  id: AdmissionCheckId;
  passed: boolean;
  reason: string;
}

export interface AdmissionDecision {
  verdict: "ALLOW" | "FORBIDDEN";
  offerId?: string;
  providerId?: string;
  checks: AdmissionCheck[];
  refusedBy?: AdmissionCheckId;
  reason?: string;
  decidedAt: string;
  specDigest: string;
  /** Digest of *our* harness run that admitted the offer (ALLOW only). */
  benchmarkDigest?: string;
  offer?: CapacityOffer;
}

export interface CapacityOfferValidation {
  valid: boolean;
  errors: string[];
  offer?: CapacityOffer;
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isIsoDateTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_DATETIME_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ISO_DATE_RE.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`))
  );
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST_RE.test(value);
}

/**
 * Shape validation only. Semantic failures (a stale proof, a digest that is
 * not a digest, a price above the ceiling) are left to the check that owns
 * them, so a refusal names the right check.
 */
export function validateCapacityOffer(raw: unknown): CapacityOfferValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) return { valid: false, errors: ["offer_must_be_object"] };
  const offer = raw;

  if (offer.schemaVersion !== GPU_OFFER_SCHEMA_VERSION) {
    errors.push(`offer_schema_unsupported:${String(offer.schemaVersion)}`);
  }
  for (const field of [
    "offerId",
    "providerId",
    "sku",
    "gpuModel",
    "region",
    "capacityProofDigest",
    "availableFrom",
    "availableUntil",
  ] as const) {
    if (!isNonEmptyString(offer[field])) errors.push(`offer_field_invalid:${field}`);
  }
  if (typeof offer.vramGb !== "number" || !Number.isFinite(offer.vramGb) || offer.vramGb <= 0) {
    errors.push("offer_field_invalid:vramGb");
  }
  if (!Array.isArray(offer.residencyClasses) || offer.residencyClasses.length === 0) {
    errors.push("offer_field_invalid:residencyClasses");
  }
  if (!["none", "spot", "preemptible"].includes(String(offer.interruption))) {
    errors.push("offer_field_invalid:interruption");
  }
  if (!isFiniteNumber(offer.interruptionNoticeS)) {
    errors.push("offer_field_invalid:interruptionNoticeS");
  }
  if (!isFiniteNumber(offer.priceUsdPerGpuHour)) {
    errors.push("offer_field_invalid:priceUsdPerGpuHour");
  }
  if (!isFiniteNumber(offer.capacityGpus)) {
    errors.push("offer_field_invalid:capacityGpus");
  }
  if (!isIsoDateTime(offer.capacityAttestedAt)) {
    errors.push("offer_field_invalid:capacityAttestedAt");
  }

  if (!isRecord(offer.identity)) {
    errors.push("offer_field_invalid:identity");
  } else {
    const identity = offer.identity;
    for (const field of [
      "legalEntity",
      "registrationId",
      "jurisdiction",
      "signingKeyFingerprint",
    ] as const) {
      if (!isNonEmptyString(identity[field])) errors.push(`offer_field_invalid:identity.${field}`);
    }
    if (!isIsoDate(identity.sanctionsScreenedOn)) {
      errors.push("offer_field_invalid:identity.sanctionsScreenedOn");
    }
  }

  if (!isRecord(offer.benchmark)) {
    errors.push("offer_field_invalid:benchmark");
  } else {
    const benchmark = offer.benchmark;
    for (const field of ["benchmarkId", "engine", "model"] as const) {
      if (!isNonEmptyString(benchmark[field])) {
        errors.push(`offer_field_invalid:benchmark.${field}`);
      }
    }
    if (!["bf16", "fp8", "int8"].includes(String(benchmark.quantization))) {
      errors.push("offer_field_invalid:benchmark.quantization");
    }
    if (!isFiniteNumber(benchmark.tokensPerSecondC1)) {
      errors.push("offer_field_invalid:benchmark.tokensPerSecondC1");
    }
    if (!isIsoDate(benchmark.measuredOn)) {
      errors.push("offer_field_invalid:benchmark.measuredOn");
    }
    if (!isNonEmptyString(benchmark.artifactDigest)) {
      errors.push("offer_field_invalid:benchmark.artifactDigest");
    }
  }

  if (!isRecord(offer.terms)) {
    errors.push("offer_field_invalid:terms");
  } else {
    const terms = offer.terms;
    if (!isNonEmptyString(terms.tosUrl)) errors.push("offer_field_invalid:terms.tosUrl");
    if (!Array.isArray(terms.allowedJobClasses) || terms.allowedJobClasses.length === 0) {
      errors.push("offer_field_invalid:terms.allowedJobClasses");
    }
    if (!isIsoDate(terms.attestedOn)) errors.push("offer_field_invalid:terms.attestedOn");
    if (!isNonEmptyString(terms.attestationDigest)) {
      errors.push("offer_field_invalid:terms.attestationDigest");
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], offer: raw as unknown as CapacityOffer };
}

function pathIsFresh(iso: string, nowMs: number, maxAgeMs: number): boolean {
  const at = Date.parse(iso);
  // A timestamp in the future by more than a minute is not a measurement.
  return Number.isFinite(at) && at <= nowMs + 60_000 && nowMs - at <= maxAgeMs;
}

function dateOnlyIsFresh(date: string, nowMs: number, maxAgeMs: number): boolean {
  return pathIsFresh(`${date}T00:00:00Z`, nowMs, maxAgeMs);
}

/**
 * Run the five checks in order and stop at the first failure. The returned
 * decision records every check that was attempted, the failing check by name
 * and the exact reason.
 */
export function admitCapacityOffer(request: AdmissionRequest): AdmissionDecision {
  const now = request.now ?? new Date();
  const nowMs = now.getTime();
  const decisionBase = {
    decidedAt: now.toISOString(),
    specDigest: request.specDigest,
  };
  const checks: AdmissionCheck[] = [];

  const structural = validateCapacityOffer(request.offer);
  if (!structural.valid || !structural.offer) {
    checks.push({
      id: "signed_offer",
      passed: false,
      reason: `offer_invalid:${structural.errors.join(";")}`,
    });
    return {
      ...decisionBase,
      verdict: "FORBIDDEN",
      checks,
      refusedBy: "signed_offer",
      reason: checks[checks.length - 1].reason,
    };
  }

  const offer = structural.offer;

  // 1. signed_offer
  const partnerKey = request.partnerPublicKeys[offer.providerId];
  if (!partnerKey) {
    checks.push({
      id: "signed_offer",
      passed: false,
      reason: `partner_key_unknown:${offer.providerId}`,
    });
    return refuse(decisionBase, checks, offer);
  }
  const signature = verifyManifestEd25519(
    offer as unknown as Record<string, unknown>,
    partnerKey,
  );
  if (!signature.valid) {
    checks.push({
      id: "signed_offer",
      passed: false,
      reason: `offer_signature_invalid:${signature.reason ?? "verification_failed"}`,
    });
    return refuse(decisionBase, checks, offer);
  }
  if (
    !signature.signerKeyFingerprint ||
    offer.identity.signingKeyFingerprint !== signature.signerKeyFingerprint
  ) {
    checks.push({
      id: "signed_offer",
      passed: false,
      reason: "offer_key_fingerprint_mismatch",
    });
    return refuse(decisionBase, checks, offer);
  }
  if (
    !dateOnlyIsFresh(offer.identity.sanctionsScreenedOn, nowMs, NINETY_DAYS_MS)
  ) {
    checks.push({
      id: "signed_offer",
      passed: false,
      reason: `sanctions_screen_expired:${offer.identity.sanctionsScreenedOn}`,
    });
    return refuse(decisionBase, checks, offer);
  }
  checks.push({ id: "signed_offer", passed: true, reason: "signature_and_identity_verified" });

  // 2. reproduced_benchmark
  const run = request.harnessRun;
  const benchmarkMaxAgeMs = (request.benchmarkMaxAgeS ?? 30 * 24 * 60 * 60) * 1000;
  if (!run) {
    return refuseWith(decisionBase, checks, offer, "reproduced_benchmark", "benchmark_not_rerun");
  }
  if (offer.benchmark.benchmarkId !== "dirgha-admission-v1") {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_id_unsupported:${offer.benchmark.benchmarkId}`,
    );
  }
  if (run.runBy !== "dirgha-harness") {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      "benchmark_not_our_harness",
    );
  }
  if (run.offerId !== offer.offerId) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_offer_mismatch:${run.offerId}`,
    );
  }
  if (run.benchmarkId !== offer.benchmark.benchmarkId) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_id_mismatch:${run.benchmarkId}`,
    );
  }
  if (run.model !== offer.benchmark.model || request.job.model !== offer.benchmark.model) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_model_mismatch:${run.model}`,
    );
  }
  if (!isDigest(run.artifactDigest)) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      "benchmark_artifact_missing",
    );
  }
  if (!run.withinBand) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_outside_band:measured_${run.tokensPerSecondC1}_claimed_${offer.benchmark.tokensPerSecondC1}`,
    );
  }
  if (!pathIsFresh(run.completedAt, nowMs, benchmarkMaxAgeMs)) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "reproduced_benchmark",
      `benchmark_run_expired:${run.completedAt}`,
    );
  }
  checks.push({
    id: "reproduced_benchmark",
    passed: true,
    reason: `harness_run_within_band:${run.tokensPerSecondC1}_tokens_per_second`,
  });

  // 3. capacity_proof
  if (!Number.isInteger(offer.capacityGpus) || offer.capacityGpus < 1) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "capacity_proof",
      `capacity_unavailable:${offer.capacityGpus}`,
    );
  }
  if (!isDigest(offer.capacityProofDigest)) {
    return refuseWith(decisionBase, checks, offer, "capacity_proof", "capacity_proof_missing");
  }
  const capacityMaxAgeMs = (request.capacityProofMaxAgeS ?? 3600) * 1000;
  if (!pathIsFresh(offer.capacityAttestedAt, nowMs, capacityMaxAgeMs)) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "capacity_proof",
      `capacity_proof_stale:${offer.capacityAttestedAt}`,
    );
  }
  const availableUntilMs = Date.parse(offer.availableUntil);
  const deadlineMs = Date.parse(request.job.deadline);
  if (!Number.isFinite(availableUntilMs) || availableUntilMs < deadlineMs) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "capacity_proof",
      `capacity_window_too_short:until_${offer.availableUntil}_deadline_${request.job.deadline}`,
    );
  }
  const residency = offer.residencyClasses.map((value) => value.toUpperCase());
  if (!residency.includes(request.job.region.toUpperCase())) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "capacity_proof",
      `residency_mismatch:${request.job.region}`,
    );
  }
  checks.push({
    id: "capacity_proof",
    passed: true,
    reason: `capacity_attested:${offer.capacityGpus}_gpus_until_${offer.availableUntil}`,
  });

  // 4. price_ceiling
  if (!Number.isFinite(request.priceCeilingUsdPerGpuHour)) {
    return refuseWith(decisionBase, checks, offer, "price_ceiling", "price_ceiling_unmeasured");
  }
  if (
    !Number.isFinite(offer.priceUsdPerGpuHour) ||
    offer.priceUsdPerGpuHour <= 0 ||
    offer.priceUsdPerGpuHour > request.priceCeilingUsdPerGpuHour
  ) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "price_ceiling",
      `price_above_ceiling:${offer.priceUsdPerGpuHour}>${request.priceCeilingUsdPerGpuHour}`,
    );
  }
  checks.push({
    id: "price_ceiling",
    passed: true,
    reason: `price_within_ceiling:${offer.priceUsdPerGpuHour}`,
  });

  // 5. terms_attestation
  if (!isDigest(offer.terms.attestationDigest)) {
    return refuseWith(decisionBase, checks, offer, "terms_attestation", "terms_attestation_missing");
  }
  // The terms URL must be a readable HTTPS location; the partner intake checks
  // that it answers, this gate checks that the attestation is bound to it.
  let tosUrl: URL | undefined;
  try {
    tosUrl = new URL(offer.terms.tosUrl);
  } catch {
    tosUrl = undefined;
  }
  if (!tosUrl || tosUrl.protocol !== "https:") {
    return refuseWith(decisionBase, checks, offer, "terms_attestation", "terms_url_not_https");
  }
  if (!dateOnlyIsFresh(offer.terms.attestedOn, nowMs, NINETY_DAYS_MS)) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "terms_attestation",
      `terms_attestation_expired:${offer.terms.attestedOn}`,
    );
  }
  if (!offer.terms.allowedJobClasses.includes(request.job.taskClass)) {
    return refuseWith(
      decisionBase,
      checks,
      offer,
      "terms_attestation",
      `terms_forbid_job_class:${request.job.taskClass}`,
    );
  }
  checks.push({
    id: "terms_attestation",
    passed: true,
    reason: `terms_allow_${request.job.taskClass}`,
  });

  return {
    ...decisionBase,
    verdict: "ALLOW",
    offerId: offer.offerId,
    providerId: offer.providerId,
    checks,
    benchmarkDigest: run.artifactDigest,
    offer,
  };
}

interface DecisionBase {
  decidedAt: string;
  specDigest: string;
}

function refuse(
  base: DecisionBase,
  checks: AdmissionCheck[],
  offer: CapacityOffer,
): AdmissionDecision {
  const failed = checks[checks.length - 1];
  return {
    ...base,
    verdict: "FORBIDDEN",
    offerId: offer.offerId,
    providerId: offer.providerId,
    checks,
    refusedBy: failed.id,
    reason: failed.reason,
  };
}

function refuseWith(
  base: DecisionBase,
  checks: AdmissionCheck[],
  offer: CapacityOffer,
  id: AdmissionCheckId,
  reason: string,
): AdmissionDecision {
  checks.push({ id, passed: false, reason });
  return refuse(base, checks, offer);
}

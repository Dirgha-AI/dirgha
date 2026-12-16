/**
 * Deterministic, fail-closed thermostability assay QC for Dirgha Lab.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  ASSAY_RESULT_SCHEMA,
  validateAssayResult,
  type AssayQcCheck,
  type AssayResult,
  type AssaySampleResult,
  type LabProvenance,
  type LabRawArtifact,
} from "../../lab-contracts/src/index.js";

export interface ThermostabilitySampleInput {
  readonly sample_id: string;
  readonly tm_c: number;
  readonly replicates?: readonly number[];
  readonly raw_sha256?: string;
}

export interface ThermostabilityControlInput {
  readonly control_id: string;
  readonly expected: string;
  readonly observed: string;
  readonly passed: boolean;
}

export interface ThermostabilityInput {
  readonly campaign_id: string;
  readonly protocol_sha256: string;
  readonly samples: readonly ThermostabilitySampleInput[];
  readonly controls: readonly ThermostabilityControlInput[];
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ThermostabilityAssayOptions {
  readonly assay_id?: string;
  readonly max_cv?: number;
}

/** Raised when input cannot produce a contract-valid assay result. */
export class ThermostabilityAssayInputError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid thermostability assay input: ${errors.join("; ")}`);
    this.name = "ThermostabilityAssayInputError";
    this.errors = [...errors];
  }
}

interface ResolvedOptions {
  readonly assay_id?: string;
  readonly max_cv: number;
}

interface EvaluatedSample {
  readonly input: ThermostabilitySampleInput;
  readonly replicates: readonly number[];
  readonly raw_artifact: LabRawArtifact;
  readonly raw_hash_generated: boolean;
  readonly id_valid: boolean;
  readonly finite: boolean;
  readonly sufficient_replicates: boolean;
  readonly cv: number;
  readonly cv_within_limit: boolean;
  readonly raw_hash_valid: boolean;
  readonly passed: boolean;
}

const DEFAULT_MAX_CV = 0.05;
const ASSAY_KIND = "thermostability";
const ASSAY_ID_DOMAIN = "dirgha.lab.thermostability-assay/1";
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalSampleData(sample: ThermostabilitySampleInput, replicates: readonly number[]): string {
  // Explicit sorted-key construction is the canonical sample representation.
  return JSON.stringify({
    replicates: [...replicates],
    sample_id: sample.sample_id,
    tm_c: Object.is(sample.tm_c, -0) ? 0 : sample.tm_c,
  });
}

function generatedRawHash(sample: ThermostabilitySampleInput, replicates: readonly number[]): string {
  return sha256(canonicalSampleData(sample, replicates));
}

function deterministicAssayId(input: ThermostabilityInput, samples: readonly EvaluatedSample[]): string {
  const identity = JSON.stringify({
    campaign_id: input.campaign_id,
    domain: ASSAY_ID_DOMAIN,
    protocol_sha256: input.protocol_sha256,
    samples: samples.map(({ input: sample, replicates, raw_artifact }) => ({
      raw_sha256: raw_artifact.sha256,
      replicates: [...replicates],
      sample_id: sample.sample_id,
      tm_c: Object.is(sample.tm_c, -0) ? 0 : sample.tm_c,
    })),
  });
  return `thermostability-${sha256(identity)}`;
}

function validateOptions(raw: unknown): ResolvedOptions {
  if (raw === undefined) return { max_cv: DEFAULT_MAX_CV };
  if (!isRecord(raw)) throw new ThermostabilityAssayInputError(["options must be an object"]);

  const errors: string[] = [];
  const assayId = raw.assay_id;
  const maxCv = raw.max_cv;
  if (assayId !== undefined && !isNonEmptyString(assayId)) {
    errors.push("options.assay_id must be a non-empty string");
  }
  if (maxCv !== undefined && (!isFiniteNumber(maxCv) || maxCv < 0)) {
    errors.push("options.max_cv must be a non-negative finite number");
  }
  if (errors.length > 0) throw new ThermostabilityAssayInputError(errors);

  return {
    ...(isNonEmptyString(assayId) ? { assay_id: assayId } : {}),
    max_cv: isFiniteNumber(maxCv) ? maxCv : DEFAULT_MAX_CV,
  };
}

function validateInput(raw: unknown): ThermostabilityInput {
  if (!isRecord(raw)) throw new ThermostabilityAssayInputError(["input must be an object"]);

  const errors: string[] = [];
  if (!isNonEmptyString(raw.campaign_id)) errors.push("campaign_id must be a non-empty string");
  if (!isSha256(raw.protocol_sha256)) errors.push("protocol_sha256 must be lowercase sha256 hex");
  if (raw.provenance !== "real" && raw.provenance !== "simulated") {
    errors.push("provenance must be real or simulated");
  }
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");

  if (!Array.isArray(raw.samples) || raw.samples.length === 0) {
    errors.push("samples must be a non-empty array");
  } else {
    raw.samples.forEach((sample, index) => {
      const path = `samples[${index}]`;
      if (!isRecord(sample)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (!isNonEmptyString(sample.sample_id)) errors.push(`${path}.sample_id must be a non-empty string`);
      if (!isFiniteNumber(sample.tm_c)) errors.push(`${path}.tm_c must be finite`);
      if (sample.replicates !== undefined) {
        if (!Array.isArray(sample.replicates) || sample.replicates.length === 0) {
          errors.push(`${path}.replicates must be a non-empty array when supplied`);
        } else if (sample.replicates.some((replicate) => !isFiniteNumber(replicate))) {
          errors.push(`${path}.replicates must contain only finite numbers`);
        }
      }
      if (sample.raw_sha256 !== undefined && !isSha256(sample.raw_sha256)) {
        errors.push(`${path}.raw_sha256 must be lowercase sha256 hex`);
      }
    });
  }

  if (!Array.isArray(raw.controls)) {
    errors.push("controls must be an array");
  } else {
    raw.controls.forEach((control, index) => {
      const path = `controls[${index}]`;
      if (!isRecord(control)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (!isNonEmptyString(control.control_id)) errors.push(`${path}.control_id must be a non-empty string`);
      if (!isNonEmptyString(control.expected)) errors.push(`${path}.expected must be a non-empty string`);
      if (!isNonEmptyString(control.observed)) errors.push(`${path}.observed must be a non-empty string`);
      if (typeof control.passed !== "boolean") errors.push(`${path}.passed must be boolean`);
    });
  }

  if (errors.length > 0) throw new ThermostabilityAssayInputError(errors);
  return raw as unknown as ThermostabilityInput;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const scale = values.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  if (scale === 0) return 0;
  const normalizedSum = values.reduce((sum, value) => sum + value / scale, 0);
  return (normalizedSum / values.length) * scale;
}

function coefficientOfVariation(values: readonly number[]): number {
  if (values.length === 0) return Number.POSITIVE_INFINITY;
  const average = mean(values);
  if (average === 0) return values.every((value) => value === 0) ? 0 : Number.POSITIVE_INFINITY;
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length;
  const cv = Math.sqrt(variance) / Math.abs(average);
  return Number.isFinite(cv) ? cv : Number.POSITIVE_INFINITY;
}

function evaluateSamples(input: ThermostabilityInput, maxCv: number): EvaluatedSample[] {
  const idCounts = new Map<string, number>();
  for (const sample of input.samples) {
    idCounts.set(sample.sample_id, (idCounts.get(sample.sample_id) ?? 0) + 1);
  }

  return input.samples.map((sample) => {
    const replicates = sample.replicates === undefined ? [sample.tm_c] : [...sample.replicates];
    const cv = coefficientOfVariation(replicates);
    const idValid = isNonEmptyString(sample.sample_id) && idCounts.get(sample.sample_id) === 1;
    const finite = isFiniteNumber(sample.tm_c) && replicates.every(isFiniteNumber);
    const sufficientReplicates = replicates.length >= 2;
    const cvWithinLimit = Number.isFinite(cv) && cv <= maxCv;
    const rawHashGenerated = sample.raw_sha256 === undefined;
    const rawArtifact: LabRawArtifact = {
      sha256: rawHashGenerated ? generatedRawHash(sample, replicates) : sample.raw_sha256 as string,
    };
    const rawHashValid = isSha256(rawArtifact.sha256);

    return {
      input: sample,
      replicates,
      raw_artifact: rawArtifact,
      raw_hash_generated: rawHashGenerated,
      id_valid: idValid,
      finite,
      sufficient_replicates: sufficientReplicates,
      cv,
      cv_within_limit: cvWithinLimit,
      raw_hash_valid: rawHashValid,
      passed: idValid && finite && sufficientReplicates && cvWithinLimit && rawHashValid,
    };
  });
}

function check(name: string, passed: boolean, details: string): AssayQcCheck {
  return { name, passed, details };
}

function buildQcChecks(
  input: ThermostabilityInput,
  samples: readonly EvaluatedSample[],
  maxCv: number,
): AssayQcCheck[] {
  const duplicateIds = [...new Set(
    input.samples
      .map((sample) => sample.sample_id)
      .filter((sampleId, index, all) => all.indexOf(sampleId) !== index),
  )].sort();
  const insufficientSamples = samples.filter((sample) => !sample.sufficient_replicates);
  const highCvSamples = samples.filter((sample) => !sample.cv_within_limit);
  const failedControls = input.controls.filter((control) => !control.passed);
  const suppliedHashes = samples.filter((sample) => !sample.raw_hash_generated).length;
  const generatedHashes = samples.length - suppliedHashes;

  return [
    check(
      "sample_ids_unique_non_empty",
      samples.every((sample) => sample.id_valid),
      duplicateIds.length === 0
        ? `${samples.length} sample IDs are non-empty and unique`
        : `duplicate sample IDs: ${duplicateIds.join(", ")}`,
    ),
    check(
      "finite_tm_and_replicates",
      samples.every((sample) => sample.finite),
      `${samples.filter((sample) => sample.finite).length}/${samples.length} samples have finite tm_c and replicates`,
    ),
    check(
      "minimum_two_replicates",
      insufficientSamples.length === 0,
      insufficientSamples.length === 0
        ? `${samples.length} samples have at least two replicates`
        : `${insufficientSamples.length} samples have fewer than two replicates: ${insufficientSamples.map((sample) => sample.input.sample_id).join(", ")}`,
    ),
    check(
      "cv_within_limit",
      highCvSamples.length === 0,
      highCvSamples.length === 0
        ? `all sample CVs are <= max_cv ${maxCv}`
        : `${highCvSamples.length} sample CVs exceed max_cv ${maxCv}: ${highCvSamples.map((sample) => `${sample.input.sample_id}=${sample.cv}`).join(", ")}`,
    ),
    check(
      "controls_passed",
      failedControls.length === 0,
      failedControls.length === 0
        ? `all ${input.controls.length} controls passed`
        : `failed controls: ${failedControls.map((control) => control.control_id).join(", ")}`,
    ),
    check(
      "raw_artifact_hashes",
      samples.every((sample) => sample.raw_hash_valid),
      `${suppliedHashes} supplied hashes; ${generatedHashes} deterministically generated hashes`,
    ),
    check(
      "protocol_sha256_valid",
      isSha256(input.protocol_sha256),
      "protocol_sha256 is lowercase SHA-256 hex",
    ),
    check(
      "assay_result_valid",
      true,
      `generated result satisfies ${ASSAY_RESULT_SCHEMA}`,
    ),
  ];
}

/**
 * Build a thermostability assay result without hardware, network, clock, or
 * randomness. Representable QC failures are returned; malformed input fails
 * closed with ThermostabilityAssayInputError.
 */
export function runThermostabilityAssay(
  input: ThermostabilityInput,
  options?: ThermostabilityAssayOptions,
): AssayResult {
  const validatedInput = validateInput(input);
  const resolvedOptions = validateOptions(options);
  const samples = evaluateSamples(validatedInput, resolvedOptions.max_cv);
  const checks = buildQcChecks(validatedInput, samples, resolvedOptions.max_cv);

  const result: AssayResult = {
    schema: ASSAY_RESULT_SCHEMA,
    assay_id: resolvedOptions.assay_id ?? deterministicAssayId(validatedInput, samples),
    campaign_id: validatedInput.campaign_id,
    protocol_sha256: validatedInput.protocol_sha256,
    kind: ASSAY_KIND,
    samples: samples.map((sample): AssaySampleResult => ({
      sample_id: sample.input.sample_id,
      value: sample.input.tm_c,
      unit: "°C",
      replicates: sample.replicates,
      raw_artifact: sample.raw_artifact,
      qc: sample.passed ? "pass" : "fail",
    })),
    controls: validatedInput.controls.map((control) => ({ ...control })),
    qc: {
      passed: checks.every((entry) => entry.passed),
      checks,
    },
    provenance: validatedInput.provenance,
    ...(validatedInput.metadata === undefined ? {} : { metadata: { ...validatedInput.metadata } }),
  };

  const validationErrors = validateAssayResult(result);
  if (validationErrors.length > 0) {
    throw new ThermostabilityAssayInputError([
      `generated assay result failed contract validation: ${validationErrors.join("; ")}`,
    ]);
  }
  return result;
}

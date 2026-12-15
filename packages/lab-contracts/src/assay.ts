/** Production assay result and QC contracts. */

import type { LabProvenance, LabRawArtifact } from "./index.js";

export const ASSAY_RESULT_SCHEMA = "dirgha.lab.assay-result/1" as const;
export const ASSAY_QC_STATUSES = ["pass", "fail", "warn", "unknown"] as const;
export type AssayQcStatus = (typeof ASSAY_QC_STATUSES)[number];

export interface AssaySampleResult {
  readonly sample_id: string;
  readonly value: number;
  readonly unit: string;
  readonly replicates: readonly number[];
  readonly raw_artifact: LabRawArtifact;
  readonly qc: AssayQcStatus;
}

export interface AssayControlResult {
  readonly control_id: string;
  readonly expected: string;
  readonly observed: string;
  readonly passed: boolean;
}

export interface AssayQcCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly details: string;
}

export interface AssayQcReport {
  readonly passed: boolean;
  readonly checks: readonly AssayQcCheck[];
}

export interface AssayResult {
  readonly schema: typeof ASSAY_RESULT_SCHEMA;
  readonly assay_id: string;
  readonly campaign_id: string;
  readonly protocol_sha256: string;
  readonly kind: string;
  readonly samples: readonly AssaySampleResult[];
  readonly controls: readonly AssayControlResult[];
  readonly qc: AssayQcReport;
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function validateAssayResult(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["assay result must be an object"];
  if (raw.schema !== ASSAY_RESULT_SCHEMA) errors.push(`schema must be ${ASSAY_RESULT_SCHEMA}`);
  for (const field of ["assay_id", "campaign_id", "kind"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (typeof raw.protocol_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.protocol_sha256)) errors.push("protocol_sha256 must be lowercase sha256 hex");
  if (!Array.isArray(raw.samples) || raw.samples.length === 0) errors.push("samples must be a non-empty array");
  else raw.samples.forEach((sample, index) => {
    const path = `samples[${index}]`;
    if (!isRecord(sample)) { errors.push(`${path} must be an object`); return; }
    if (!isNonEmptyString(sample.sample_id)) errors.push(`${path}.sample_id must be a non-empty string`);
    if (!isFiniteNumber(sample.value)) errors.push(`${path}.value must be finite`);
    if (!isNonEmptyString(sample.unit)) errors.push(`${path}.unit must be a non-empty string`);
    if (!Array.isArray(sample.replicates) || sample.replicates.length === 0 || sample.replicates.some((value) => !isFiniteNumber(value))) errors.push(`${path}.replicates must be a non-empty numeric array`);
    if (!isRecord(sample.raw_artifact) || typeof sample.raw_artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sample.raw_artifact.sha256)) errors.push(`${path}.raw_artifact.sha256 must be lowercase sha256 hex`);
    if (!(ASSAY_QC_STATUSES as readonly unknown[]).includes(sample.qc)) errors.push(`${path}.qc is unknown`);
  });
  if (!Array.isArray(raw.controls)) errors.push("controls must be an array");
  else raw.controls.forEach((control, index) => {
    const path = `controls[${index}]`;
    if (!isRecord(control)) { errors.push(`${path} must be an object`); return; }
    if (!isNonEmptyString(control.control_id)) errors.push(`${path}.control_id must be a non-empty string`);
    if (!isNonEmptyString(control.expected)) errors.push(`${path}.expected must be a non-empty string`);
    if (!isNonEmptyString(control.observed)) errors.push(`${path}.observed must be a non-empty string`);
    if (typeof control.passed !== "boolean") errors.push(`${path}.passed must be boolean`);
  });
  if (!isRecord(raw.qc) || typeof raw.qc.passed !== "boolean" || !Array.isArray(raw.qc.checks)) errors.push("qc must contain passed and checks");
  else raw.qc.checks.forEach((check, index) => {
    if (!isRecord(check) || !isNonEmptyString(check.name) || typeof check.passed !== "boolean" || !isNonEmptyString(check.details)) errors.push(`qc.checks[${index}] is malformed`);
  });
  if (!["real", "simulated"].includes(String(raw.provenance))) errors.push("provenance must be real or simulated");
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");
  return errors;
}

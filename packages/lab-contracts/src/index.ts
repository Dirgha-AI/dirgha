/**
 * Dirgha Lab frozen contracts.
 *
 * The JSON Schemas in `schemas/` are the canonical wire contracts. These
 * TypeScript types and validators mirror them for runtime producers and
 * consumers. Validation is structural and fail-closed; it is not a safety
 * certification or a claim that a protocol is scientifically valid.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./artifact.js";
export * from "./compiler.js";
export * from "./authoring.js";
export * from "./runtime.js";
export * from "./evidence.js";
export * from "./driver.js";
export * from "./assay.js";
export * from "./campaign.js";

export const LAB_PROTOCOL_SCHEMA = "dirgha.lab.protocol/1" as const;
export const LAB_EXPERIMENT_SCHEMA = "dirgha.lab.experiment/1" as const;
export const LAB_OBSERVATION_SCHEMA = "dirgha.lab.observation/1" as const;
export const LAB_OUTCOME_SCHEMA = "dirgha.lab.outcome/1" as const;
export const LAB_CAPABILITY_SCHEMA = "dirgha.lab-capability/1" as const;

export const LAB_PROVENANCE = ["real", "simulated"] as const;
export type LabProvenance = (typeof LAB_PROVENANCE)[number];

export const LAB_ACTION_EFFECTS = ["read", "simulate", "physical", "safety"] as const;
export type LabActionEffect = (typeof LAB_ACTION_EFFECTS)[number];

export const LAB_RISK_LEVELS = ["low", "moderate", "high", "critical"] as const;
export type LabRiskLevel = (typeof LAB_RISK_LEVELS)[number];

export const LAB_EXPERIMENT_STATUSES = [
  "draft",
  "approved",
  "running",
  "verifying",
  "done",
  "failed",
  "canceled",
] as const;
export type LabExperimentStatus = (typeof LAB_EXPERIMENT_STATUSES)[number];

export const LAB_QC_STATUSES = ["pass", "fail", "warn", "unknown"] as const;
export type LabQcStatus = (typeof LAB_QC_STATUSES)[number];

export interface LabProtocolStep {
  readonly id: string;
  readonly action: string;
  readonly instrument?: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly preconditions?: readonly string[];
  readonly postconditions?: readonly string[];
  readonly max_duration_s?: number;
  readonly hazard?: LabRiskLevel;
}

export interface LabProtocol {
  readonly schema: typeof LAB_PROTOCOL_SCHEMA;
  readonly protocol_id: string;
  readonly version: string;
  readonly name: string;
  readonly steps: readonly LabProtocolStep[];
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly hazards: readonly LabRiskLevel[];
  readonly stop_conditions: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabProtocolRef {
  readonly protocol_id: string;
  readonly version: string;
  readonly sha256: string;
}

export interface LabSample {
  readonly sample_id: string;
  readonly kind: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabBudget {
  readonly max_cost_cents?: number;
  readonly max_duration_s?: number;
  readonly max_experiments?: number;
}

export interface LabExperiment {
  readonly schema: typeof LAB_EXPERIMENT_SCHEMA;
  readonly experiment_id: string;
  readonly hypothesis_id: string;
  readonly protocol: LabProtocolRef;
  readonly samples: readonly LabSample[];
  readonly instruments: readonly string[];
  readonly budget: LabBudget;
  readonly approvals: readonly string[];
  readonly status: LabExperimentStatus;
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabRawArtifact {
  readonly sha256: string;
  readonly uri?: string;
  readonly media_type?: string;
}

export interface LabObservation {
  readonly schema: typeof LAB_OBSERVATION_SCHEMA;
  readonly observation_id: string;
  readonly experiment_id: string;
  readonly sample_id: string;
  readonly instrument_id: string;
  readonly occurred_at: string;
  readonly unit: string;
  readonly value: number;
  readonly raw_artifact: LabRawArtifact;
  readonly qc: LabQcStatus;
  readonly provenance: LabProvenance;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabOutcome {
  readonly schema: typeof LAB_OUTCOME_SCHEMA;
  readonly outcome_id: string;
  readonly experiment_id: string;
  readonly status: "succeeded" | "failed" | "unknown";
  readonly reason: string;
  readonly artifacts: readonly LabRawArtifact[];
  readonly stopped_reason?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabCapabilityAction {
  readonly name: string;
  readonly effect: LabActionEffect;
  readonly risk: LabRiskLevel;
  readonly reversible: boolean;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface LabCapability {
  readonly schema: typeof LAB_CAPABILITY_SCHEMA;
  readonly instrument_id: string;
  readonly kind: string;
  readonly firmware?: string;
  readonly actions: readonly LabCapabilityAction[];
  readonly limits: Readonly<Record<string, number>>;
  readonly health: "healthy" | "degraded" | "unavailable" | "unknown";
  readonly provenance: LabProvenance;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function validateMetadata(value: unknown, path: string, errors: string[]): void {
  if (value !== undefined && !isRecord(value)) errors.push(`${path} must be an object`);
}

function validateRawArtifact(value: unknown, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  if (!isSha256(value.sha256)) errors.push(`${path}.sha256 must be lowercase sha256 hex`);
  if (value.uri !== undefined && !isNonEmptyString(value.uri)) errors.push(`${path}.uri must be a non-empty string`);
  if (value.media_type !== undefined && !isNonEmptyString(value.media_type)) errors.push(`${path}.media_type must be a non-empty string`);
}

export function validateProtocol(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["protocol must be an object"];
  if (raw.schema !== LAB_PROTOCOL_SCHEMA) errors.push(`schema must be ${LAB_PROTOCOL_SCHEMA}`);
  for (const field of ["protocol_id", "version", "name"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push("steps must be a non-empty array");
  } else {
    const ids = new Set<string>();
    raw.steps.forEach((step, index) => {
      const path = `steps[${index}]`;
      if (!isRecord(step)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (!isNonEmptyString(step.id)) errors.push(`${path}.id must be a non-empty string`);
      else if (ids.has(step.id)) errors.push(`${path}.id must be unique`);
      else ids.add(step.id);
      if (!isNonEmptyString(step.action)) errors.push(`${path}.action must be a non-empty string`);
      if (step.instrument !== undefined && !isNonEmptyString(step.instrument)) errors.push(`${path}.instrument must be a non-empty string`);
      if (!isRecord(step.parameters)) errors.push(`${path}.parameters must be an object`);
      if (step.preconditions !== undefined && !isStringArray(step.preconditions)) errors.push(`${path}.preconditions must be a string array`);
      if (step.postconditions !== undefined && !isStringArray(step.postconditions)) errors.push(`${path}.postconditions must be a string array`);
      if (step.max_duration_s !== undefined && !isPositiveInteger(step.max_duration_s)) errors.push(`${path}.max_duration_s must be a positive integer`);
      if (step.hazard !== undefined && !(LAB_RISK_LEVELS as readonly unknown[]).includes(step.hazard)) errors.push(`${path}.hazard is unknown`);
    });
  }
  if (!isRecord(raw.parameters)) errors.push("parameters must be an object");
  if (!Array.isArray(raw.hazards) || raw.hazards.some((h) => !(LAB_RISK_LEVELS as readonly unknown[]).includes(h))) errors.push("hazards must contain known risk levels");
  if (!isStringArray(raw.stop_conditions) || raw.stop_conditions.length === 0) errors.push("stop_conditions must be a non-empty string array");
  validateMetadata(raw.metadata, "metadata", errors);
  return errors;
}

export function validateExperiment(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["experiment must be an object"];
  if (raw.schema !== LAB_EXPERIMENT_SCHEMA) errors.push(`schema must be ${LAB_EXPERIMENT_SCHEMA}`);
  for (const field of ["experiment_id", "hypothesis_id"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!isRecord(raw.protocol)) {
    errors.push("protocol must be an object");
  } else {
    if (!isNonEmptyString(raw.protocol.protocol_id)) errors.push("protocol.protocol_id must be a non-empty string");
    if (!isNonEmptyString(raw.protocol.version)) errors.push("protocol.version must be a non-empty string");
    if (!isSha256(raw.protocol.sha256)) errors.push("protocol.sha256 must be lowercase sha256 hex");
  }
  if (!Array.isArray(raw.samples) || raw.samples.length === 0) {
    errors.push("samples must be a non-empty array");
  } else {
    const ids = new Set<string>();
    raw.samples.forEach((sample, index) => {
      const path = `samples[${index}]`;
      if (!isRecord(sample)) {
        errors.push(`${path} must be an object`);
        return;
      }
      if (!isNonEmptyString(sample.sample_id)) errors.push(`${path}.sample_id must be a non-empty string`);
      else if (ids.has(sample.sample_id)) errors.push(`${path}.sample_id must be unique`);
      else ids.add(sample.sample_id);
      if (!isNonEmptyString(sample.kind)) errors.push(`${path}.kind must be a non-empty string`);
      validateMetadata(sample.metadata, `${path}.metadata`, errors);
    });
  }
  if (!isStringArray(raw.instruments) || raw.instruments.length === 0) errors.push("instruments must be a non-empty string array");
  if (!isRecord(raw.budget)) {
    errors.push("budget must be an object");
  } else {
    for (const field of ["max_cost_cents", "max_duration_s"] as const) {
      if (raw.budget[field] !== undefined && !isNonNegativeNumber(raw.budget[field])) errors.push(`budget.${field} must be a non-negative number`);
    }
    if (raw.budget.max_experiments !== undefined && !isPositiveInteger(raw.budget.max_experiments)) errors.push("budget.max_experiments must be a positive integer");
  }
  if (!isStringArray(raw.approvals)) errors.push("approvals must be a string array");
  if (!(LAB_EXPERIMENT_STATUSES as readonly unknown[]).includes(raw.status)) errors.push("status is unknown");
  if (!(LAB_PROVENANCE as readonly unknown[]).includes(raw.provenance)) errors.push("provenance must be real or simulated");
  validateMetadata(raw.metadata, "metadata", errors);
  return errors;
}

export function validateObservation(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["observation must be an object"];
  if (raw.schema !== LAB_OBSERVATION_SCHEMA) errors.push(`schema must be ${LAB_OBSERVATION_SCHEMA}`);
  for (const field of ["observation_id", "experiment_id", "sample_id", "instrument_id", "unit"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!isTimestamp(raw.occurred_at)) errors.push("occurred_at must be an ISO timestamp");
  if (!isFiniteNumber(raw.value)) errors.push("value must be a finite number");
  validateRawArtifact(raw.raw_artifact, "raw_artifact", errors);
  if (!(LAB_QC_STATUSES as readonly unknown[]).includes(raw.qc)) errors.push("qc is unknown");
  if (!(LAB_PROVENANCE as readonly unknown[]).includes(raw.provenance)) errors.push("provenance must be real or simulated");
  validateMetadata(raw.metadata, "metadata", errors);
  return errors;
}

function validateDriverResult(raw: unknown, kind: "read" | "execute"): string[] {
  if (!isRecord(raw)) return [`driver ${kind} result must be an object`];
  const errors: string[] = [];
  if (kind === "execute" && !["succeeded", "failed", "unknown"].includes(String(raw.status))) errors.push("status is unknown");
  if (!Array.isArray(raw.observations)) errors.push("observations must be an array");
  else raw.observations.forEach((observation, index) => {
    validateObservation(observation).forEach((error) => errors.push(`observations[${index}]: ${error}`));
  });
  if (!Array.isArray(raw.artifacts)) errors.push("artifacts must be an array");
  else raw.artifacts.forEach((artifact, index) => validateRawArtifact(artifact, `artifacts[${index}]`, errors));
  validateMetadata(raw.metadata, "metadata", errors);
  if (kind === "execute" && raw.error !== undefined) {
    if (!isRecord(raw.error)) errors.push("error must be an object");
    else {
      if (!isNonEmptyString(raw.error.code)) errors.push("error.code must be a non-empty string");
      if (!isNonEmptyString(raw.error.message)) errors.push("error.message must be a non-empty string");
    }
  }
  return errors;
}

export function validateDriverReadResult(raw: unknown): string[] {
  return validateDriverResult(raw, "read");
}

export function validateDriverExecuteResult(raw: unknown): string[] {
  return validateDriverResult(raw, "execute");
}

export function validateOutcome(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["outcome must be an object"];
  if (raw.schema !== LAB_OUTCOME_SCHEMA) errors.push(`schema must be ${LAB_OUTCOME_SCHEMA}`);
  for (const field of ["outcome_id", "experiment_id", "reason"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!["succeeded", "failed", "unknown"].includes(String(raw.status))) errors.push("status is unknown");
  if (!Array.isArray(raw.artifacts)) errors.push("artifacts must be an array");
  else raw.artifacts.forEach((artifact, index) => validateRawArtifact(artifact, `artifacts[${index}]`, errors));
  if (raw.stopped_reason !== undefined && !isNonEmptyString(raw.stopped_reason)) errors.push("stopped_reason must be a non-empty string");
  validateMetadata(raw.metadata, "metadata", errors);
  return errors;
}

export function validateCapability(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["capability must be an object"];
  if (raw.schema !== LAB_CAPABILITY_SCHEMA) errors.push(`schema must be ${LAB_CAPABILITY_SCHEMA}`);
  for (const field of ["instrument_id", "kind"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (raw.firmware !== undefined && !isNonEmptyString(raw.firmware)) errors.push("firmware must be a non-empty string");
  if (!Array.isArray(raw.actions) || raw.actions.length === 0) errors.push("actions must be a non-empty array");
  else raw.actions.forEach((action, index) => {
    const path = `actions[${index}]`;
    if (!isRecord(action)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(action.name)) errors.push(`${path}.name must be a non-empty string`);
    if (!(LAB_ACTION_EFFECTS as readonly unknown[]).includes(action.effect)) errors.push(`${path}.effect is unknown`);
    if (!(LAB_RISK_LEVELS as readonly unknown[]).includes(action.risk)) errors.push(`${path}.risk is unknown`);
    if (typeof action.reversible !== "boolean") errors.push(`${path}.reversible must be boolean`);
    if (action.effect === "physical" && action.risk === "low") errors.push(`${path}.physical actions require moderate or higher risk`);
    if (action.parameters !== undefined && !isRecord(action.parameters)) errors.push(`${path}.parameters must be an object`);
  });
  if (!isRecord(raw.limits) || Object.values(raw.limits).some((limit) => !isNonNegativeNumber(limit))) errors.push("limits must be an object of non-negative numbers");
  if (!["healthy", "degraded", "unavailable", "unknown"].includes(String(raw.health))) errors.push("health is unknown");
  if (!(LAB_PROVENANCE as readonly unknown[]).includes(raw.provenance)) errors.push("provenance must be real or simulated");
  return errors;
}

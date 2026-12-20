/** Vendor-neutral lab driver and operations contracts. */

import type { CompiledAction } from "./compiler.js";
import type { LabCapability, LabObservation, LabRawArtifact } from "./index.js";

export const DRIVER_MODES = ["simulation", "shadow", "supervised", "autonomous"] as const;
export type DriverMode = (typeof DRIVER_MODES)[number];

export const CALIBRATION_STATUSES = ["valid", "expired", "missing", "invalid"] as const;
export type CalibrationStatus = (typeof CALIBRATION_STATUSES)[number];

export interface DriverIdentity {
  readonly instrument_id: string;
  readonly kind: string;
  readonly firmware?: string;
  readonly model?: string;
  readonly serial?: string;
}

export interface DriverHealth {
  readonly state: "healthy" | "degraded" | "unavailable" | "unknown";
  readonly checked_at: string;
  readonly message: string;
}

export interface CalibrationRecord {
  readonly instrument_id: string;
  readonly status: CalibrationStatus;
  readonly calibrated_at?: string;
  readonly valid_until?: string;
  readonly evidence_sha256?: string;
  readonly notes?: string;
}

export interface DriverReadResult {
  readonly observations: readonly LabObservation[];
  readonly artifacts: readonly LabRawArtifact[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DriverExecuteResult {
  readonly status: "succeeded" | "failed" | "unknown";
  readonly observations: readonly LabObservation[];
  readonly artifacts: readonly LabRawArtifact[];
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/** Per-command context supplied by an approval-gated caller. */
export interface DriverExecuteContext {
  /** Human approval reference required for physical actions on real hardware. */
  readonly approval_ref?: string;
}

export interface LabDriver {
  readonly name: string;
  readonly mode: DriverMode;
  identify(): Promise<DriverIdentity>;
  health(): Promise<DriverHealth>;
  capabilities(): LabCapability;
  calibration(): Promise<CalibrationRecord>;
  read(parameters?: Readonly<Record<string, unknown>>): Promise<DriverReadResult>;
  execute(action: CompiledAction, context?: DriverExecuteContext): Promise<DriverExecuteResult>;
  stop(): Promise<void>;
}

export interface ResourceReservation {
  readonly reservation_id: string;
  readonly instrument_id: string;
  readonly campaign_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly state: "held" | "active" | "released" | "expired";
}

export interface ScheduledJob {
  readonly job_id: string;
  readonly campaign_id: string;
  readonly instrument_id: string;
  readonly action: CompiledAction;
  readonly not_before: string;
  readonly deadline: string;
  readonly priority: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

export function validateDriverIdentity(raw: unknown): string[] {
  if (!isRecord(raw)) return ["driver identity must be an object"];
  const errors: string[] = [];
  if (!isNonEmptyString(raw.instrument_id)) errors.push("instrument_id must be a non-empty string");
  if (!isNonEmptyString(raw.kind)) errors.push("kind must be a non-empty string");
  for (const field of ["firmware", "model", "serial"] as const) {
    if (raw[field] !== undefined && !isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  return errors;
}

export function validateDriverHealth(raw: unknown): string[] {
  if (!isRecord(raw)) return ["driver health must be an object"];
  const errors: string[] = [];
  if (!["healthy", "degraded", "unavailable", "unknown"].includes(String(raw.state))) errors.push("state is unknown");
  if (!isTimestamp(raw.checked_at)) errors.push("checked_at must be an ISO timestamp");
  if (!isNonEmptyString(raw.message)) errors.push("message must be a non-empty string");
  return errors;
}

export function validateCalibrationRecord(raw: unknown): string[] {
  if (!isRecord(raw)) return ["calibration record must be an object"];
  const errors: string[] = [];
  if (!isNonEmptyString(raw.instrument_id)) errors.push("instrument_id must be a non-empty string");
  if (!(CALIBRATION_STATUSES as readonly unknown[]).includes(raw.status)) errors.push("status is unknown");
  for (const field of ["calibrated_at", "valid_until"] as const) {
    if (raw[field] !== undefined && !isTimestamp(raw[field])) errors.push(`${field} must be an ISO timestamp`);
  }
  if (raw.evidence_sha256 !== undefined && (typeof raw.evidence_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.evidence_sha256))) {
    errors.push("evidence_sha256 must be lowercase sha256 hex");
  }
  return errors;
}

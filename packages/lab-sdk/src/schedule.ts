/**
 * Deterministic multi-assay scheduling over a workcell's instruments.
 *
 * Reservations use the existing half-open interval scheduler. This module adds
 * request validation, sequential allocation per instrument, and a reproducible
 * plan report. It performs no I/O and contacts no hardware.
 */

import { validateWorkcell, type LabWorkcell } from "../../lab-contracts/src/index.js";
import { ResourceScheduler } from "../../lab-ops/src/index.js";

export const ASSAY_SCHEDULE_SCHEMA = "dirgha.lab.assay-schedule/1" as const;

export interface AssayScheduleEntry {
  readonly assay_id: string;
  readonly instrument_id: string;
  /** Positive integer duration in seconds. */
  readonly duration_s: number;
  /** Optional explicit start; conflicts are reported instead of shifted. */
  readonly requested_start?: string;
}

export interface AssayScheduleRequest {
  readonly starts_at: string;
  /** Positive integer spacing between consecutive reservations per instrument. */
  readonly gap_s?: number;
  readonly assays: readonly AssayScheduleEntry[];
}

export interface AssayScheduleReservation {
  readonly assay_id: string;
  readonly instrument_id: string;
  readonly reservation_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
}

export interface AssayScheduleConflict {
  readonly assay_id: string;
  readonly instrument_id: string;
  readonly message: string;
}

export interface AssaySchedulePlan {
  readonly schema: typeof ASSAY_SCHEDULE_SCHEMA;
  readonly workcell_id: string;
  readonly ok: boolean;
  readonly starts_at: string;
  readonly gap_s: number;
  readonly reservations: readonly AssayScheduleReservation[];
  readonly conflicts: readonly AssayScheduleConflict[];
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

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function validateAssayScheduleRequest(raw: unknown): string[] {
  if (!isRecord(raw)) return ["schedule request must be an object"];
  const errors: string[] = [];
  if (!isTimestamp(raw.starts_at)) errors.push("starts_at must be an ISO timestamp");
  if (raw.gap_s !== undefined && (!Number.isInteger(raw.gap_s) || (raw.gap_s as number) < 0)) errors.push("gap_s must be a non-negative integer");
  if (!Array.isArray(raw.assays) || raw.assays.length === 0) {
    errors.push("assays must be a non-empty array");
    return errors;
  }
  const ids = new Set<string>();
  raw.assays.forEach((entry, index) => {
    const path = `assays[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.assay_id)) errors.push(`${path}.assay_id must be a non-empty string`);
    else if (ids.has(entry.assay_id)) errors.push(`${path}.assay_id must be unique`);
    else ids.add(entry.assay_id);
    if (!isNonEmptyString(entry.instrument_id)) errors.push(`${path}.instrument_id must be a non-empty string`);
    if (!isPositiveInteger(entry.duration_s)) errors.push(`${path}.duration_s must be a positive integer`);
    if (entry.requested_start !== undefined && !isTimestamp(entry.requested_start)) errors.push(`${path}.requested_start must be an ISO timestamp`);
  });
  return errors;
}

export function validateAssaySchedulePlan(raw: unknown): string[] {
  if (!isRecord(raw)) return ["schedule plan must be an object"];
  const errors: string[] = [];
  if (raw.schema !== ASSAY_SCHEDULE_SCHEMA) errors.push(`schema must be ${ASSAY_SCHEDULE_SCHEMA}`);
  if (!isNonEmptyString(raw.workcell_id)) errors.push("workcell_id must be a non-empty string");
  if (typeof raw.ok !== "boolean") errors.push("ok must be a boolean");
  if (!isTimestamp(raw.starts_at)) errors.push("starts_at must be an ISO timestamp");
  if (!Number.isInteger(raw.gap_s) || (raw.gap_s as number) < 0) errors.push("gap_s must be a non-negative integer");
  if (!Array.isArray(raw.reservations)) errors.push("reservations must be an array");
  else raw.reservations.forEach((entry, index) => {
    if (!isRecord(entry)) { errors.push(`reservations[${index}] must be an object`); return; }
    for (const field of ["assay_id", "instrument_id", "reservation_id"] as const) {
      if (!isNonEmptyString(entry[field])) errors.push(`reservations[${index}].${field} must be a non-empty string`);
    }
    if (!isTimestamp(entry.starts_at) || !isTimestamp(entry.ends_at)) errors.push(`reservations[${index}] must have ISO starts_at and ends_at`);
    else if (Date.parse(entry.ends_at as string) <= Date.parse(entry.starts_at as string)) errors.push(`reservations[${index}].ends_at must be after starts_at`);
  });
  if (!Array.isArray(raw.conflicts)) errors.push("conflicts must be an array");
  else raw.conflicts.forEach((entry, index) => {
    if (!isRecord(entry)) errors.push(`conflicts[${index}] must be an object`);
    else if (!isNonEmptyString(entry.message)) errors.push(`conflicts[${index}].message must be a non-empty string`);
  });
  if (typeof raw.ok === "boolean" && Array.isArray(raw.conflicts) && raw.ok !== (raw.conflicts.length === 0)) {
    errors.push("ok must match conflicts");
  }
  return errors;
}

/**
 * Allocate reservations per instrument. Entries without `requested_start` are
 * placed after the instrument's previous reservation plus `gap_s`. Entries with
 * `requested_start` keep that start or are recorded as conflicts.
 */
export function scheduleAssays(workcell: LabWorkcell, request: AssayScheduleRequest): AssaySchedulePlan {
  const errors = validateWorkcell(workcell);
  if (errors.length > 0) throw new TypeError(`Invalid workcell: ${errors.join("; ")}`);
  const requestErrors = validateAssayScheduleRequest(request);
  if (requestErrors.length > 0) throw new TypeError(`Invalid schedule request: ${requestErrors.join("; ")}`);

  const instruments = new Set(workcell.instruments.map((instrument) => instrument.instrument_id));
  const gapMs = (request.gap_s ?? 0) * 1000;
  const scheduler = new ResourceScheduler();
  const nextFree = new Map<string, number>();
  const reservations: AssayScheduleReservation[] = [];
  const conflicts: AssayScheduleConflict[] = [];

  for (const entry of request.assays) {
    if (!instruments.has(entry.instrument_id)) {
      conflicts.push({ assay_id: entry.assay_id, instrument_id: entry.instrument_id, message: `Unknown instrument ${entry.instrument_id}` });
      continue;
    }
    const durationMs = entry.duration_s * 1000;
    const requested = entry.requested_start === undefined ? undefined : Date.parse(entry.requested_start);
    const cursor = nextFree.get(entry.instrument_id) ?? Date.parse(request.starts_at);
    const start = requested ?? cursor;
    const end = start + durationMs;
    try {
      const reservation = scheduler.reserve({
        campaign_id: entry.assay_id,
        instrument_id: entry.instrument_id,
        starts_at: new Date(start).toISOString(),
        ends_at: new Date(end).toISOString(),
      });
      reservations.push({
        assay_id: entry.assay_id,
        instrument_id: entry.instrument_id,
        reservation_id: reservation.reservation_id,
        starts_at: reservation.starts_at,
        ends_at: reservation.ends_at,
      });
      nextFree.set(entry.instrument_id, Math.max(cursor, end) + gapMs);
    } catch (error) {
      conflicts.push({
        assay_id: entry.assay_id,
        instrument_id: entry.instrument_id,
        message: error instanceof Error ? error.message : String(error),
      });
      nextFree.set(entry.instrument_id, Math.max(cursor, end) + gapMs);
    }
  }

  return {
    schema: ASSAY_SCHEDULE_SCHEMA,
    workcell_id: workcell.workcell_id,
    ok: conflicts.length === 0,
    starts_at: request.starts_at,
    gap_s: request.gap_s ?? 0,
    reservations,
    conflicts,
  };
}

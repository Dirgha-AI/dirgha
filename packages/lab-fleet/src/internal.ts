/** Internal validation, timestamp and snapshot helpers shared by fleet modules. */

import { FleetError } from "./errors.js";

/** A caller-supplied clock value. Deterministic callers pass an ISO string. */
export type FleetNow = string | number | Date;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

export function timestampMs(value: unknown, field: string): number {
  if (!isTimestamp(value)) throw new FleetError("INVALID_INPUT", `${field} must be an ISO timestamp`, { field });
  return Date.parse(value);
}

export function nowMs(value: FleetNow): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) throw new FleetError("INVALID_INPUT", "now must be a valid date", { field: "now" });
    return ms;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new FleetError("INVALID_INPUT", "now must be a finite number", { field: "now" });
    return value;
  }
  return timestampMs(value, "now");
}

/** Normalize an injected clock value to a canonical ISO-8601 UTC timestamp. */
export function toIsoTimestamp(value: FleetNow, field = "now"): string {
  if (typeof value === "string") {
    timestampMs(value, field);
    return new Date(Date.parse(value)).toISOString();
  }
  return new Date(nowMs(value)).toISOString();
}

export function snapshot<T>(value: T): T {
  return structuredClone(value);
}

export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

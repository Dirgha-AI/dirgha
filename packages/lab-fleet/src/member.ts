/** Fleet member contracts and structural validation. */

import { isNonEmptyString, isRecord, isTimestamp } from "./internal.js";

export interface FleetMemberDriver {
  readonly instrument_id: string;
  readonly kind: string;
}

export interface FleetMember {
  readonly member_id: string;
  readonly workcell_id: string;
  readonly site: string;
  readonly software_version: string;
  readonly drivers: readonly FleetMemberDriver[];
  readonly registered_at: string;
}

/**
 * Validate one member. Drivers must be non-empty and unique by instrument ID
 * within the member; duplicate instruments would double-count health and
 * calibration evidence.
 */
export function validateFleetMember(raw: unknown): string[] {
  if (!isRecord(raw)) return ["fleet member must be an object"];
  const errors: string[] = [];
  for (const field of ["member_id", "workcell_id", "site", "software_version"] as const) {
    if (!isNonEmptyString(raw[field])) errors.push(`${field} must be a non-empty string`);
  }
  if (!isTimestamp(raw.registered_at)) errors.push("registered_at must be an ISO timestamp");
  if (!Array.isArray(raw.drivers) || raw.drivers.length === 0) {
    errors.push("drivers must be a non-empty array");
  } else {
    const instrumentIds = new Set<string>();
    raw.drivers.forEach((driver, index) => {
      if (!isRecord(driver)) {
        errors.push(`drivers[${index}] must be an object`);
        return;
      }
      if (!isNonEmptyString(driver.instrument_id)) {
        errors.push(`drivers[${index}].instrument_id must be a non-empty string`);
      } else if (instrumentIds.has(driver.instrument_id)) {
        errors.push(`drivers[${index}].instrument_id must be unique within the member`);
      } else {
        instrumentIds.add(driver.instrument_id);
      }
      if (!isNonEmptyString(driver.kind)) errors.push(`drivers[${index}].kind must be a non-empty string`);
    });
  }
  return errors;
}

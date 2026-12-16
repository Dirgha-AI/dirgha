/**
 * Calibration expiry sweep across every instrument in a fleet registry.
 *
 * Buckets are fail-closed: a record that is absent, attributable to another
 * instrument, or marked missing is `missing`; a record that is expired,
 * invalid, malformed or has no provable future `valid_until` is `expired`;
 * a current record within the horizon is `expiring`; otherwise `valid`.
 */

import { validateCalibrationRecord, type CalibrationRecord } from "../../lab-contracts/src/index.js";
import { FleetError } from "./errors.js";
import { compareStrings, isRecord, nowMs, type FleetNow } from "./internal.js";
import { validateFleetRegistry, type FleetRegistry } from "./registry.js";

export const FLEET_CALIBRATION_SCHEMA = "dirgha.lab.fleet-calibration/1" as const;

export type FleetCalibrationBucket = "expired" | "expiring" | "valid" | "missing";

export interface FleetCalibrationEntry {
  readonly member_id: string;
  readonly instrument_id: string;
  readonly status: FleetCalibrationBucket;
  readonly valid_until: string | null;
  readonly days_remaining: number | null;
}

export interface FleetCalibrationReport {
  readonly schema: typeof FLEET_CALIBRATION_SCHEMA;
  readonly expired: number;
  readonly expiring: number;
  readonly valid: number;
  readonly missing: number;
  readonly entries: readonly FleetCalibrationEntry[];
}

const DAY_MS = 86_400_000;

function entry(
  memberId: string,
  instrumentId: string,
  status: FleetCalibrationBucket,
  validUntil: string | null,
  daysRemaining: number | null,
): FleetCalibrationEntry {
  return { member_id: memberId, instrument_id: instrumentId, status, valid_until: validUntil, days_remaining: daysRemaining };
}

function classifyCalibration(
  memberId: string,
  instrumentId: string,
  raw: unknown,
  now: number,
  horizonMs: number,
): FleetCalibrationEntry {
  // A record that is not an object or names another instrument is not evidence
  // for this instrument.
  if (!isRecord(raw) || raw.instrument_id !== instrumentId) return entry(memberId, instrumentId, "missing", null, null);

  const validUntil = typeof raw.valid_until === "string" && !Number.isNaN(Date.parse(raw.valid_until))
    ? raw.valid_until
    : null;
  const daysRemaining = validUntil === null ? null : Math.ceil((Date.parse(validUntil) - now) / DAY_MS);
  const status = raw.status;

  if (status === "missing") return entry(memberId, instrumentId, "missing", validUntil, daysRemaining);
  if (status !== "valid") return entry(memberId, instrumentId, "expired", validUntil, daysRemaining);

  // A valid record with structural errors or no provable expiry is not usable.
  if (validateCalibrationRecord(raw).length > 0 || validUntil === null) {
    return entry(memberId, instrumentId, "expired", validUntil, daysRemaining);
  }

  const expiresAt = Date.parse(validUntil);
  if (expiresAt <= now) return entry(memberId, instrumentId, "expired", validUntil, daysRemaining);
  if (expiresAt <= now + horizonMs) return entry(memberId, instrumentId, "expiring", validUntil, daysRemaining);
  return entry(memberId, instrumentId, "valid", validUntil, daysRemaining);
}

/**
 * Sweep every registered instrument into expired/expiring/valid/missing.
 * Entries are sorted by member ID then instrument ID and the four counts are
 * exactly the number of entries in each bucket.
 */
export function calibrationExpirySweep(
  registry: FleetRegistry,
  calibrationByInstrument: Readonly<Record<string, CalibrationRecord | undefined>>,
  now: FleetNow,
  horizonDays: number,
): FleetCalibrationReport {
  const registryErrors = validateFleetRegistry(registry);
  if (registryErrors.length > 0) {
    throw new FleetError("INVALID_REGISTRY", `Invalid fleet registry: ${registryErrors.join("; ")}`, { errors: registryErrors });
  }
  if (!isRecord(calibrationByInstrument)) {
    throw new FleetError("INVALID_INPUT", "calibrationByInstrument must be an object", { field: "calibrationByInstrument" });
  }
  if (typeof horizonDays !== "number" || !Number.isFinite(horizonDays) || horizonDays < 0) {
    throw new FleetError("INVALID_INPUT", "horizonDays must be a non-negative finite number", { field: "horizonDays" });
  }
  const current = nowMs(now);
  const horizonMs = horizonDays * DAY_MS;

  const entries: FleetCalibrationEntry[] = [...registry.members]
    .sort((left, right) => compareStrings(left.member_id, right.member_id))
    .flatMap((member) => [...member.drivers]
      .sort((left, right) => compareStrings(left.instrument_id, right.instrument_id))
      .map((driver) => {
        const raw = Object.prototype.hasOwnProperty.call(calibrationByInstrument, driver.instrument_id)
          ? calibrationByInstrument[driver.instrument_id]
          : undefined;
        return classifyCalibration(member.member_id, driver.instrument_id, raw, current, horizonMs);
      }));

  const report: FleetCalibrationReport = {
    schema: FLEET_CALIBRATION_SCHEMA,
    expired: entries.filter((item) => item.status === "expired").length,
    expiring: entries.filter((item) => item.status === "expiring").length,
    valid: entries.filter((item) => item.status === "valid").length,
    missing: entries.filter((item) => item.status === "missing").length,
    entries,
  };
  return report;
}

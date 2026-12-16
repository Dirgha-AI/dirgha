/**
 * Calibration expiry sweep across every instrument in a fleet registry.
 *
 * Buckets are fail-closed: a record that is absent, attributable to another
 * instrument, or marked missing is `missing`; a record that is expired,
 * invalid, malformed or has no provable future `valid_until` is `expired`;
 * a current record within the horizon is `expiring`; otherwise `valid`.
 */
import { type CalibrationRecord } from "../../lab-contracts/src/index.js";
import { type FleetNow } from "./internal.js";
import { type FleetRegistry } from "./registry.js";
export declare const FLEET_CALIBRATION_SCHEMA: "dirgha.lab.fleet-calibration/1";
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
/**
 * Sweep every registered instrument into expired/expiring/valid/missing.
 * Entries are sorted by member ID then instrument ID and the four counts are
 * exactly the number of entries in each bucket.
 */
export declare function calibrationExpirySweep(registry: FleetRegistry, calibrationByInstrument: Readonly<Record<string, CalibrationRecord | undefined>>, now: FleetNow, horizonDays: number): FleetCalibrationReport;

/**
 * Deterministic multi-assay scheduling over a workcell's instruments.
 *
 * Reservations use the existing half-open interval scheduler. This module adds
 * request validation, sequential allocation per instrument, and a reproducible
 * plan report. It performs no I/O and contacts no hardware.
 */
import { type LabWorkcell } from "../../lab-contracts/src/index.js";
export declare const ASSAY_SCHEDULE_SCHEMA: "dirgha.lab.assay-schedule/1";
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
export declare function validateAssayScheduleRequest(raw: unknown): string[];
export declare function validateAssaySchedulePlan(raw: unknown): string[];
/**
 * Allocate reservations per instrument. Entries without `requested_start` are
 * placed after the instrument's previous reservation plus `gap_s`. Entries with
 * `requested_start` keep that start or are recorded as conflicts.
 */
export declare function scheduleAssays(workcell: LabWorkcell, request: AssayScheduleRequest): AssaySchedulePlan;

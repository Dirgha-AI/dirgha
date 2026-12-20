/** Vendor-neutral lab driver and operations contracts. */
import type { CompiledAction } from "./compiler.js";
import type { LabCapability, LabObservation, LabRawArtifact } from "./index.js";
export declare const DRIVER_MODES: readonly ["simulation", "shadow", "supervised", "autonomous"];
export type DriverMode = (typeof DRIVER_MODES)[number];
export declare const CALIBRATION_STATUSES: readonly ["valid", "expired", "missing", "invalid"];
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
export declare function validateDriverIdentity(raw: unknown): string[];
export declare function validateDriverHealth(raw: unknown): string[];
export declare function validateCalibrationRecord(raw: unknown): string[];

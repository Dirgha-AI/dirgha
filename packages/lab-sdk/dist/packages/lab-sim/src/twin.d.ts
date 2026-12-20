/**
 * Deterministic offline workcell twin.
 *
 * The twin is a synthetic bookkeeping model for volumes, plate maps, simulated
 * time, temperature evolution, injected faults and replayable traces. It is
 * deliberately simple and deterministic; it is NOT a physics-validated model
 * of any instrument, liquid or thermal system. Every output is marked
 * `simulated: true`.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CompiledProtocol, type LabWorkcell } from "../../lab-contracts/src/index.js";
export declare const WORKCELL_TWIN_TRACE_SCHEMA: "dirgha.lab.twin-trace/1";
export declare const WORKCELL_TWIN_MODEL: "synthetic-bookkeeping-v1";
export declare const TWIN_FAULT_TYPES: readonly ["pipette_failure", "temperature_drift", "missed_step", "volume_short"];
export type TwinFaultType = (typeof TWIN_FAULT_TYPES)[number];
export interface TwinFault {
    readonly type: TwinFaultType;
    /** Exactly one target is required. Action targets are more specific. */
    readonly action_id?: string;
    readonly instrument_id?: string;
    /** Signed temperature offset in Celsius for temperature_drift. Defaults to 5. */
    readonly delta_c?: number;
    /** Fraction of requested volume not delivered (0..1] for volume_short. Defaults to 0.5. */
    readonly shortfall_fraction?: number;
    /** Optional plate/well restriction for temperature_drift. */
    readonly plate_id?: string;
    readonly well_id?: string;
}
export interface TwinClock {
    now_s(): number;
    advance_s(seconds: number): void;
}
export interface TwinRng {
    /** Returns a number in [0, 1). */
    next(): number;
}
/** Default injected clock: deterministic simulated seconds starting at start_s. */
export declare class DeterministicClock implements TwinClock {
    private current;
    constructor(start_s?: number);
    now_s(): number;
    advance_s(seconds: number): void;
}
/** Default injected RNG: deterministic 32-bit seeded generator (mulberry32). */
export declare class SeededRng implements TwinRng {
    private state;
    constructor(seed?: number);
    next(): number;
}
export interface TwinWellInitial {
    readonly well_id: string;
    readonly volume_ul?: number;
    readonly temperature_c?: number;
    readonly contents?: readonly string[];
}
export interface TwinPlateDefinition {
    readonly plate_id: string;
    readonly rows: number;
    readonly columns: number;
    readonly initial_temperature_c?: number;
    readonly max_volume_ul?: number;
    readonly wells?: readonly TwinWellInitial[];
}
export interface TwinConfig {
    readonly twin_id?: string;
    readonly plates: readonly TwinPlateDefinition[];
    readonly ambient_temperature_c?: number;
    /** Synthetic linear temperature approach rate; not a physical calibration. */
    readonly thermal_rate_c_per_s?: number;
    /** Synthetic measurement noise span in Celsius; 0 disables noise but still draws RNG. */
    readonly measurement_noise_c?: number;
    readonly sample_wells?: Readonly<Record<string, {
        readonly plate_id: string;
        readonly well_id: string;
    }>>;
}
export interface TwinOptions {
    readonly clock?: TwinClock;
    readonly rng?: TwinRng;
    readonly seed?: number;
    readonly start_time_s?: number;
    readonly faults?: readonly TwinFault[];
    readonly max_duration_s?: number;
}
export interface TwinWellState {
    readonly well_id: string;
    readonly volume_ul: number;
    readonly temperature_c: number;
    readonly contents: readonly string[];
}
export interface TwinPlateState {
    readonly plate_id: string;
    readonly rows: number;
    readonly columns: number;
    readonly wells: Readonly<Record<string, TwinWellState>>;
}
export interface TwinState {
    readonly elapsed_s: number;
    readonly clock_s: number;
    readonly plates: Readonly<Record<string, TwinPlateState>>;
}
export type TwinActionStatus = "running" | "succeeded" | "failed" | "skipped";
export type TwinReportStatus = "succeeded" | "failed" | "stopped";
export interface TwinEvent {
    readonly sequence: number;
    readonly type: "action_started" | "action_succeeded" | "action_failed" | "action_skipped" | "simulation_stopped";
    readonly clock_s: number;
    readonly elapsed_s: number;
    readonly action_id: string | null;
    readonly instrument_id: string | null;
    readonly status: TwinActionStatus | null;
    readonly details: Readonly<Record<string, unknown>>;
    readonly previous_hash: string | null;
    readonly hash: string;
}
export interface TwinFaultOutcome {
    readonly type: TwinFaultType;
    readonly action_id: string | null;
    readonly instrument_id: string | null;
    readonly triggered: boolean;
    readonly outcome: "action_failed" | "action_skipped" | "not_triggered";
    readonly details: Readonly<Record<string, unknown>>;
}
export interface TwinReport {
    readonly schema: typeof WORKCELL_TWIN_TRACE_SCHEMA;
    readonly model: typeof WORKCELL_TWIN_MODEL;
    readonly simulated: true;
    readonly twin_id: string;
    readonly protocol_id: string;
    readonly protocol_version: string;
    readonly protocol_sha256: string;
    readonly workcell_id: string;
    readonly config_sha256: string;
    readonly clock_source: "injected" | "deterministic";
    readonly rng_source: "injected" | "deterministic";
    readonly seed: number;
    readonly start_time_s: number;
    readonly max_duration_s: number | null;
    readonly faults: readonly TwinFault[];
    readonly status: TwinReportStatus;
    readonly ok: boolean;
    readonly errors: readonly string[];
    readonly events: readonly TwinEvent[];
    readonly fault_outcomes: readonly TwinFaultOutcome[];
    readonly initial_state: TwinState;
    readonly final_state: TwinState;
    readonly elapsed_s: number;
    readonly estimated_duration_s: number;
    readonly trace_sha256: string;
}
export interface TwinReplayResult {
    readonly ok: boolean;
    readonly verified: boolean;
    readonly byte_identical: boolean;
    readonly errors: readonly string[];
    readonly recorded_sha256: string | null;
    readonly replayed_sha256: string | null;
}
/**
 * Deterministic workcell twin. `run()` is repeatable when given deterministic
 * clock and RNG inputs; injected clock/RNG objects are advanced as simulated
 * time and measurements occur.
 */
export declare class WorkcellTwin {
    private readonly protocol;
    private readonly workcell;
    private readonly config;
    private readonly clockOption;
    private readonly rngOption;
    private readonly seed;
    private readonly startTime;
    private readonly maxDuration;
    private readonly faults;
    private readonly validationErrors;
    private readonly configSha256;
    private readonly validConfig;
    constructor(protocol: CompiledProtocol, workcell: LabWorkcell, config: TwinConfig, options?: TwinOptions);
    run(): TwinReport;
    private buildReport;
}
/** Validate, run to completion and return a replayable twin report. */
export declare function runWorkcellTwin(protocol: CompiledProtocol, workcell: LabWorkcell, config: TwinConfig, options?: TwinOptions): TwinReport;
/** Deterministic canonical serialization of a twin report (with trailing newline). */
export declare function serializeTwinTrace(report: TwinReport): string;
/** Offline integrity check of a recorded twin trace. Does not rerun it. */
export declare function verifyWorkcellTwinTrace(report: unknown): string[];
/**
 * Replay a recorded twin trace from the same protocol, workcell and config.
 * The trace must pass integrity checks and the rerun must serialize
 * byte-identically. Injected clock/RNG traces need fresh equivalent instances
 * passed in `options`; otherwise deterministic defaults are used.
 */
export declare function replayWorkcellTwin(protocol: CompiledProtocol, workcell: LabWorkcell, config: TwinConfig, recorded: TwinReport, options?: TwinOptions): TwinReplayResult;

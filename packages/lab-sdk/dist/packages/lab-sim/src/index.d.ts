/**
 * Deterministic offline simulator for compiled Dirgha Lab protocols.
 *
 * This package models instrument actions; it never contacts hardware or a
 * network. Validation and action refusal are deliberately fail-closed.
 * Licensed under the Apache License, Version 2.0.
 */
import { type CompiledProtocol, type LabCapability, type LabWorkcell } from "../../lab-contracts/src/index.js";
export declare const SIMULATION_FAULT_TYPES: readonly ["timeout", "unavailable", "parameter_out_of_range"];
export type SimulationFaultType = (typeof SIMULATION_FAULT_TYPES)[number];
export interface SimulationFault {
    readonly type: SimulationFaultType;
    /** Exactly one target is required. An action target is more specific. */
    readonly action_id?: string;
    readonly instrument_id?: string;
    /** Timeout duration in simulated seconds. Defaults to the action limit, or 1s. */
    readonly duration_s?: number;
}
export interface SimulationOptions {
    /** Hard wall-clock limit measured in simulated seconds. */
    readonly max_duration_s?: number;
    readonly faults?: readonly SimulationFault[];
}
export type SimulationActionStatus = "pending" | "running" | "succeeded" | "failed";
export type SimulationStatus = "idle" | "running" | "succeeded" | "failed" | "stopped";
export interface SimulationInstrumentState {
    readonly health: LabCapability["health"];
    readonly status: "idle" | "active" | "unavailable";
    readonly active_action_id: string | null;
}
export interface SimulationState {
    readonly status: SimulationStatus;
    readonly active_action_id: string | null;
    readonly completed_action_ids: readonly string[];
    readonly failed_action_ids: readonly string[];
    readonly elapsed_s: number;
    readonly instruments: Readonly<Record<string, SimulationInstrumentState>>;
}
export interface SimulationEvent {
    readonly sequence: number;
    readonly type: "action_started" | "action_succeeded" | "action_failed" | "simulation_stopped";
    readonly elapsed_s: number;
    readonly action_id: string | null;
    readonly instrument_id: string | null;
    readonly status: SimulationActionStatus | null;
    readonly details: Readonly<Record<string, unknown>>;
    readonly previous_hash: string | null;
    readonly hash: string;
}
export interface SimulationReport {
    readonly ok: boolean;
    readonly simulated: true;
    readonly protocol_id: string;
    readonly protocol_version: string;
    readonly protocol_sha256: string;
    readonly workcell_id: string;
    readonly events: readonly SimulationEvent[];
    readonly state: SimulationState;
    readonly errors: readonly string[];
    readonly estimated_duration_s: number;
    readonly observed_duration_s: number;
}
/** Recursively sort object keys; arrays retain their protocol order. */
export declare function canonicalJson(value: unknown): string;
/** Verify both the embedded hashes and the previous-hash links of a trace. */
export declare function verifyEventTrace(events: readonly SimulationEvent[]): string[];
/**
 * Incremental simulator. One step starts an action; the next completes it.
 * `step()` and `observe()` are synchronous and have no external side effects.
 */
export declare class WorkcellSimulator {
    private readonly protocol;
    private readonly workcell;
    private readonly maxDuration;
    private readonly configuredFaults;
    private readonly validationErrors;
    private faults;
    private events;
    private actionStatuses;
    private activeActionId;
    private completed;
    private failed;
    private elapsed;
    private status;
    private runtimeErrors;
    private instruments;
    private stopped;
    constructor(protocol: CompiledProtocol, workcell: LabWorkcell, options?: SimulationOptions);
    reset(): void;
    /** Add a deterministic fault, rejecting ambiguous or invalid targets. */
    injectFault(fault: SimulationFault): void;
    step(): SimulationState;
    /** Run to a terminal state (or a validation refusal). */
    run(): SimulationReport;
    observe(): SimulationState;
    report(): SimulationReport;
    private append;
}
/** Compile-independent convenience API: validate, simulate to completion, report. */
export declare function simulateCompiledProtocol(protocol: CompiledProtocol, workcell: LabWorkcell, options?: SimulationOptions): SimulationReport;

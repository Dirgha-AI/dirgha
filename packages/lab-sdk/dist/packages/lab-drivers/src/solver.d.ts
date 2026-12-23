/**
 * External-process solver adapters (CFD/FEA/SPICE class tools).
 *
 * A solver is an installed binary, never linked library code: the adapter
 * materializes a case template directory with numeric parameter substitution,
 * builds an argv, runs the binary inside the case directory under a timeout,
 * and parses only the declared output files. A missing binary fails closed with
 * `SOLVER_NOT_INSTALLED`; a timeout, non-zero exit or absent output fails with
 * its own code. A failed run never carries metrics, so a caller cannot mistake
 * a crash for a result.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CalibrationRecord, type CompiledAction, type DriverExecuteContext, type DriverExecuteResult, type DriverHealth, type DriverIdentity, type DriverReadResult, type LabCapability } from "../../lab-contracts/src/index.js";
import { type DriverCapabilityDescriptor, type DriverConnectionStatus, type DriverStatus, type LabDriverAdapter } from "./adapter.js";
export declare const SOLVER_CASE_CAPABILITY = "solve_case";
export declare const SOLVER_AGGREGATES: readonly ["last", "max", "min", "mean"];
export type SolverAggregate = (typeof SOLVER_AGGREGATES)[number];
export declare const SOLVER_ERROR_CODES: readonly ["INVALID_CASE_PARAMETERS", "CASE_TEMPLATE_INVALID", "CASE_DIR_NOT_EMPTY", "SOLVER_NOT_INSTALLED", "SOLVER_TIMEOUT", "SOLVER_FAILED", "SOLVER_OUTPUT_MISSING", "SOLVER_OUTPUT_INVALID"];
export type SolverErrorCode = (typeof SOLVER_ERROR_CODES)[number];
/** One declared output file the adapter is allowed to read back. */
export interface SolverOutputDeclaration {
    /** Path relative to the materialized case directory. */
    readonly file: string;
    /** Metric name; defaults to the file name without its extension. */
    readonly metric?: string;
    /** Reduction over the value column; defaults to `last`. */
    readonly aggregate?: SolverAggregate;
    readonly media_type?: string;
    /** Zero-based numeric column holding the metric value; defaults to 1. */
    readonly value_column?: number;
}
export interface SolverProcessRequest {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly timeout_ms: number;
    readonly max_output_bytes: number;
}
export interface SolverProcessResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timed_out: boolean;
    readonly error?: {
        readonly code?: string;
        readonly message: string;
    };
}
/** Injectable execution seam: tests supply a fake, production spawns a child. */
export type SolverRunner = (request: SolverProcessRequest) => Promise<SolverProcessResult>;
export interface SolverArgvContext {
    readonly work_dir: string;
    readonly entry_file: string;
    readonly log_file: string;
}
export type SolverArgvBuilder = (context: SolverArgvContext) => readonly string[];
export interface SolverRunRequest {
    readonly case_id: string;
    /** Directory the case is materialized into; must be absent or empty. */
    readonly work_dir: string;
    readonly parameters?: Readonly<Record<string, number>>;
    readonly timeout_ms?: number;
}
export interface SolverArtifact {
    readonly file: string;
    readonly sha256: string;
    readonly media_type: string;
    readonly points?: number;
    readonly metric?: string;
    readonly value?: number;
}
export interface SolverRunResult {
    readonly ok: boolean;
    readonly solver: string;
    readonly kind: string;
    readonly command: string;
    readonly case_id: string;
    readonly work_dir: string;
    readonly parameters: Readonly<Record<string, number>>;
    readonly metrics: Readonly<Record<string, number>>;
    readonly inputs: readonly SolverArtifact[];
    readonly outputs: readonly SolverArtifact[];
    readonly solver_version: string | null;
    readonly duration_ms: number;
    readonly exit_status: number | null;
    readonly log_tail: string | null;
    readonly error: {
        readonly code: SolverErrorCode;
        readonly message: string;
    } | null;
}
export interface SolverProbeOptions {
    readonly command: string;
    readonly args?: readonly string[];
    readonly runner?: SolverRunner;
    readonly timeout_ms?: number;
    readonly version_pattern?: RegExp;
}
export interface SolverProbeResult {
    readonly available: boolean;
    readonly command: string;
    readonly version: string | null;
    readonly error: string | null;
}
export interface ExternalSolverOptions {
    /** Stable solver id written into results and metadata, e.g. `ngspice`. */
    readonly solver_id: string;
    readonly kind?: string;
    readonly instrument_id?: string;
    readonly mode?: "shadow" | "supervised";
    readonly command: string;
    readonly base_args?: readonly string[];
    readonly template_dir: string;
    /** Case input file inside the template directory, e.g. `divider.cir`. */
    readonly entry_file: string;
    readonly outputs: readonly SolverOutputDeclaration[];
    readonly timeout_ms?: number;
    readonly max_output_bytes?: number;
    /** Solver log file the adapter truncates to a tail in results. */
    readonly log_file?: string;
    readonly probe_args?: readonly string[];
    readonly probe_version_pattern?: RegExp;
    readonly runner?: SolverRunner;
    readonly clock?: () => Date;
    readonly argv_builder?: SolverArgvBuilder;
}
/** Deterministic decimal rendering of a parameter value for a case template. */
export declare function formatSolverParameter(value: number): string;
/** Probe an installed solver binary without running a case. */
export declare function probeExternalSolver(options: SolverProbeOptions): Promise<SolverProbeResult>;
/**
 * Adapter for any installed solver binary driven through a case template and
 * declared output files.
 */
export declare class ExternalSolverDriver implements LabDriverAdapter {
    readonly name: string;
    readonly adapter: string;
    readonly mode: "shadow" | "supervised";
    readonly instrumentId: string;
    readonly kind: string;
    readonly solverId: string;
    readonly model: string;
    private readonly command;
    private readonly baseArgs;
    private readonly templateDir;
    private readonly entryFile;
    private readonly outputs;
    private readonly timeoutMs;
    private readonly maxOutputBytes;
    private readonly logFile;
    private readonly probeArgs;
    private readonly probeVersionPattern?;
    private readonly runner;
    private readonly clock;
    private readonly argvBuilder;
    private readonly descriptorList;
    private disconnectedByCaller;
    private connectionMessage;
    private probeState;
    private probeMessage;
    private solverVersion;
    private stoppedLocally;
    constructor(options: ExternalSolverOptions);
    private nowIso;
    private capabilityHealth;
    private connectionStatus;
    /** Probe the binary once; repeated calls reuse the first answer. */
    probe(): Promise<SolverProbeResult>;
    descriptors(): readonly DriverCapabilityDescriptor[];
    connect(): Promise<DriverConnectionStatus>;
    status(): Promise<DriverStatus>;
    disconnect(): Promise<void>;
    identify(): Promise<DriverIdentity>;
    health(): Promise<DriverHealth>;
    capabilities(): LabCapability;
    calibration(): Promise<CalibrationRecord>;
    read(): Promise<DriverReadResult>;
    execute(action: CompiledAction, _context?: DriverExecuteContext): Promise<DriverExecuteResult>;
    /** Run one materialized case. Runtime failures are returned, never thrown. */
    run(request: SolverRunRequest): Promise<SolverRunResult>;
    private materialize;
    private readLogTail;
    isStoppedLocally(): boolean;
    stop(): Promise<void>;
}
/**
 * Version banner pattern that matches only the solver's own name, so a
 * differently named binary (for example a test stub) never reports a borrowed
 * version number.
 */
export declare function solverVersionPattern(solverName: string): RegExp;

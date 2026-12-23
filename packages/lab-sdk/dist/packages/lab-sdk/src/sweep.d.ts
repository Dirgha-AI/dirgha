/**
 * Parameter-sweep orchestrator for external solvers.
 *
 * A sweep spec declares a case template, a numeric parameter grid, a target
 * metric and a hard budget (maximum runs plus optional wall clock). The
 * orchestrator compiles the grid, runs it through a bounded worker pool of
 * external solver processes, writes one signed evidence bundle per run, and
 * emits a deterministic summary JSON plus a plain SVG plot. It never links
 * solver code and never reports a metric for a run that did not produce one.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { type SolverOutputDeclaration, type SolverRunner } from "../../lab-drivers/src/index.js";
export declare const SWEEP_SPEC_SCHEMA: "dirgha.lab.sweep-spec/1";
export declare const SWEEP_SUMMARY_SCHEMA: "dirgha.lab.sweep-summary/1";
export declare const SWEEP_SOLVER_KINDS: readonly ["ngspice", "external"];
export type SweepSolverKind = (typeof SWEEP_SOLVER_KINDS)[number];
export declare const SWEEP_STOP_REASONS: readonly ["completed", "budget_wallclock"];
export type SweepStopReason = (typeof SWEEP_STOP_REASONS)[number];
export declare const SWEEP_MAX_GRID_RUNS = 1000;
export declare const SWEEP_MAX_CONCURRENCY = 8;
export declare const SWEEP_DEFAULT_CONCURRENCY = 2;
export interface SweepSolverSpec {
    readonly kind: SweepSolverKind;
    readonly id?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    /** argv for the availability/version probe; defaults to `--version`. */
    readonly probe_args?: readonly string[];
    readonly case_template: string;
    readonly entry_file: string;
    readonly outputs: readonly SolverOutputDeclaration[];
    readonly timeout_ms?: number;
}
export interface SweepBudget {
    readonly max_runs: number;
    readonly max_wall_clock_s?: number;
    readonly concurrency?: number;
}
export interface SweepObjective {
    readonly metric: string;
    readonly direction: "maximize" | "minimize";
}
export interface SweepSpec {
    readonly schema: typeof SWEEP_SPEC_SCHEMA;
    readonly sweep_id: string;
    readonly solver: SweepSolverSpec;
    readonly grid: Readonly<Record<string, readonly number[]>>;
    readonly objective: SweepObjective;
    readonly budget: SweepBudget;
    readonly output_dir?: string;
}
export interface SweepRunEntry {
    readonly run_id: string;
    readonly status: "succeeded" | "failed" | "skipped";
    readonly parameters: Readonly<Record<string, number>>;
    readonly metrics: Readonly<Record<string, number>>;
    readonly value: number | null;
    readonly duration_ms: number;
    readonly evidence_file: string | null;
    readonly evidence_sha256: string | null;
    readonly evidence_verified: boolean;
    readonly error: {
        readonly code: string;
        readonly message: string;
    } | null;
}
export interface SweepSummary {
    readonly schema: typeof SWEEP_SUMMARY_SCHEMA;
    readonly sweep_id: string;
    readonly objective: SweepObjective;
    readonly solver: {
        readonly kind: SweepSolverKind;
        readonly id: string;
        readonly command: string;
        readonly version: string | null;
        readonly provenance: "simulated";
    };
    readonly budget: {
        readonly max_runs: number;
        readonly max_wall_clock_s: number | null;
        readonly concurrency: number;
        readonly planned_runs: number;
        readonly executed_runs: number;
        readonly failed_runs: number;
        readonly skipped_runs: number;
        readonly stopped_reason: SweepStopReason;
    };
    readonly best: {
        readonly run_id: string;
        readonly value: number;
        readonly parameters: Readonly<Record<string, number>>;
    } | null;
    readonly runs: readonly SweepRunEntry[];
    readonly artifacts: {
        readonly plot: string;
    };
    readonly created_at: string;
}
export interface SweepRunOptions {
    readonly seal?: CampaignSealOptions;
    /** Overrides `spec.output_dir`; resolved against `base_dir`. */
    readonly output_dir?: string;
    /** Directory that relative spec paths resolve against (the spec's folder). */
    readonly base_dir?: string;
    readonly runner?: SolverRunner;
    readonly clock?: () => Date;
    readonly now_ms?: () => number;
}
export interface SweepOutcome {
    readonly ok: boolean;
    readonly summary: SweepSummary;
    readonly verification: {
        readonly ok: boolean;
        readonly errors: readonly string[];
    };
    readonly paths: {
        readonly summary: string;
        readonly plot: string;
        readonly evidence: readonly string[];
    };
    readonly errors: readonly string[];
}
/** Validate a sweep spec, returning every problem with its JSON path. */
export declare function validateSweepSpec(raw: unknown): string[];
export interface SweepGridPoint {
    readonly run_id: string;
    readonly parameters: Readonly<Record<string, number>>;
}
/** Compile the grid into ordered runs, sorted by parameter name then value order. */
export declare function expandSweepGrid(spec: SweepSpec): SweepGridPoint[];
/** Render a deterministic plain-SVG plot of the sweep (no chart dependency). */
export declare function renderSweepSvg(summary: SweepSummary): string;
/**
 * Run a validated sweep spec end to end.
 *
 * Throws `LabSdkError("INVALID_INPUT")` for a malformed spec and
 * `LabSdkError("SWEEP_BUDGET_EXCEEDED")` when the grid is larger than
 * `budget.max_runs`, in both cases before any solver process starts.
 */
export declare function runSweep(rawSpec: unknown, options?: SweepRunOptions): Promise<SweepOutcome>;

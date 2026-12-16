/**
 * Deterministic policy-comparison benchmark over the existing lab-bench
 * objectives. Runs the built-in random, grid and kernel-UCB policies across
 * fixed seeds and reports best value, evaluation count and a per-policy
 * reproducibility digest. No wall clock is read.
 */
import type { BenchmarkObjectiveSpec } from "./types.js";
export declare const OPTIMIZATION_BENCHMARK_POLICIES: readonly ["grid", "kernel-ucb", "random"];
export type OptimizationBenchmarkPolicyName = (typeof OPTIMIZATION_BENCHMARK_POLICIES)[number];
export declare const OPTIMIZATION_BENCHMARK_SEEDS: readonly number[];
export interface OptimizationBenchmarkObjective {
    readonly objective_id: string;
    readonly objective_spec: BenchmarkObjectiveSpec;
}
/** Existing deterministic objectives: smooth quadratic and the Rosenbrock valley. */
export declare const OPTIMIZATION_BENCHMARK_OBJECTIVES: readonly OptimizationBenchmarkObjective[];
export interface OptimizationPolicyResult {
    readonly policy: OptimizationBenchmarkPolicyName;
    /** Best (lowest) value observed across seeds, or null when no run evaluated a point. */
    readonly best_value: number | null;
    /** Total objective evaluations across seeds. */
    readonly evaluations: number;
    readonly reproducible: boolean;
    /** SHA-256 of the canonical per-seed trace summary. */
    readonly reproducibility_sha256: string;
}
export interface OptimizationBenchmarkObjectiveResult {
    readonly objective_id: string;
    readonly objective_spec: BenchmarkObjectiveSpec;
    readonly results: readonly OptimizationPolicyResult[];
}
export interface OptimizationBenchmarkSection {
    readonly seeds: readonly number[];
    readonly policies: readonly OptimizationBenchmarkPolicyName[];
    readonly objectives: readonly OptimizationBenchmarkObjectiveResult[];
}
export interface OptimizationBenchmarkOptions {
    readonly seeds?: readonly number[];
    readonly policies?: readonly OptimizationBenchmarkPolicyName[];
    readonly objectives?: readonly OptimizationBenchmarkObjective[];
}
/** Run every policy on every objective for every seed. Output is fully sorted. */
export declare function runOptimizationBenchmark(options?: OptimizationBenchmarkOptions): Promise<OptimizationBenchmarkSection>;
/** Canonical digest of an optimization section, for cross-run stability checks. */
export declare function optimizationSectionSha256(section: OptimizationBenchmarkSection): string;

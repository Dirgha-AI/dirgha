/** Deterministic benchmark execution and policy comparison. */
import { type BenchmarkPolicy } from "./policy.js";
import type { OptimizationPolicyBase } from "../../lab-optimize/src/index.js";
import type { BenchmarkObjectiveFn, BenchmarkObjectiveSpec, BenchmarkReport, RunBenchmarkInput } from "./types.js";
export interface PolicyAggregate {
    readonly policy: string;
    readonly runs: number;
    readonly mean_best_value: number;
    readonly mean_experiments: number;
    readonly mean_total_cost_cents: number;
    readonly mean_experiments_to_target: number | null;
    readonly mean_cost_to_target: number | null;
    readonly target_hit_rate: number;
    readonly reproducibility_rate: number;
}
export interface PolicyComparison {
    readonly objective_spec: BenchmarkObjectiveSpec;
    readonly seeds: readonly number[];
    readonly policies: readonly PolicyAggregate[];
    readonly winner: string | null;
    readonly reports: readonly BenchmarkReport[];
}
/**
 * Run a pure policy/objective twice, report the first trace, and measure whether
 * the second canonical trace and metrics are identical.
 */
export declare function runBenchmark(input: RunBenchmarkInput): Promise<BenchmarkReport>;
export declare function comparePolicies(policies: readonly (string | BenchmarkPolicy | OptimizationPolicyBase)[], seeds: readonly number[], objective_fn: BenchmarkObjectiveFn, objective_spec: BenchmarkObjectiveSpec): Promise<PolicyComparison>;

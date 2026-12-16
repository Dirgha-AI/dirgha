/** Shared types for deterministic offline benchmarks. */
import type { CampaignObjective, CampaignStopReason, ExperimentResult } from "../../lab-contracts/src/index.js";
import type { OptimizationPolicyBase } from "../../lab-optimize/src/index.js";
export type BenchmarkObjectiveKind = "quadratic" | "noisy-quadratic" | "rosenbrock";
/** A minimization objective compatible with the campaign contract. */
export interface BenchmarkObjectiveSpec extends CampaignObjective {
    readonly direction: "minimize";
    readonly kind: BenchmarkObjectiveKind;
    /** Coordinates follow alphabetically sorted bound names. */
    readonly optimum?: readonly number[];
    /** Standard deviation of seeded noise; only valid for noisy-quadratic. */
    readonly noise_scale?: number;
}
export interface BenchmarkExperiment extends ExperimentResult {
    readonly rationale: string;
}
export interface ObjectiveContext {
    readonly spec: BenchmarkObjectiveSpec;
    readonly seed: number;
    /** Zero-based experiment index, stable across repeated runs. */
    readonly experiment_index: number;
}
export type BenchmarkObjectiveFn = (parameters: Readonly<Record<string, number>>, context: ObjectiveContext) => number | Promise<number>;
export interface BenchmarkMetrics {
    readonly best_value: number | null;
    readonly experiments_to_target: number | null;
    readonly cost_to_target: number | null;
    readonly total_cost_cents: number;
    readonly stopped_reason: CampaignStopReason;
    readonly reproducibility_ok: boolean;
}
export interface BenchmarkReport extends BenchmarkMetrics {
    readonly policy: string;
    readonly policy_version: string;
    readonly seed: number;
    readonly objective_spec: BenchmarkObjectiveSpec;
    readonly experiments: readonly BenchmarkExperiment[];
    readonly best_parameters: Readonly<Record<string, number>> | null;
    readonly canonical_experiment_sequence: string;
    readonly experiment_sequence_sha256: string;
    readonly errors: readonly string[];
}
export interface RunBenchmarkInput {
    readonly policy: string | import("./policy.js").BenchmarkPolicy | OptimizationPolicyBase;
    readonly objective_fn: BenchmarkObjectiveFn;
    readonly objective_spec: BenchmarkObjectiveSpec;
    readonly seed: number;
    readonly cost_per_experiment?: number;
}
export interface PolicyProposalContext {
    readonly seed: number;
    readonly objective_spec: BenchmarkObjectiveSpec;
    readonly experiment_index: number;
    readonly previous_results: readonly BenchmarkExperiment[];
}

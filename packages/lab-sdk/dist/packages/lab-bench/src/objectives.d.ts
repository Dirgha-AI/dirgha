/** Deterministic minimization objectives. No global random state is used. */
import type { BenchmarkObjectiveFn, BenchmarkObjectiveSpec } from "./types.js";
export declare function validateBenchmarkObjectiveSpec(spec: BenchmarkObjectiveSpec): string[];
export declare function assertBenchmarkObjectiveSpec(spec: BenchmarkObjectiveSpec): void;
/** Sum of squared distances from zero (or spec.optimum). */
export declare function quadratic(parameters: Readonly<Record<string, number>>, spec?: BenchmarkObjectiveSpec): number;
/** Quadratic plus Gaussian noise derived only from seed and experiment index. */
export declare function noisyQuadratic(parameters: Readonly<Record<string, number>>, context?: {
    readonly spec?: BenchmarkObjectiveSpec;
    readonly seed?: number;
    readonly experiment_index?: number;
    readonly noise_scale?: number;
}): number;
/** Classic two-dimensional Rosenbrock valley. */
export declare function rosenbrock(parameters: Readonly<Record<string, number>>, spec?: BenchmarkObjectiveSpec): number;
/** Bind an objective specification to a function usable by runBenchmark. */
export declare function createObjective(spec: BenchmarkObjectiveSpec): BenchmarkObjectiveFn;

/**
 * Deterministic multi-objective and constrained search.
 *
 * Candidates are generated from a seeded, shifted Halton sequence over the
 * declared parameter bounds. Every candidate is evaluated once, constraints are
 * checked explicitly, and the returned Pareto front contains only feasible,
 * non-dominated samples in a deterministic order. No clock, network, or
 * hardware I/O is involved.
 */
import type { ParameterBound } from "../../lab-contracts/src/index.js";
export declare const MULTI_OBJECTIVE_SCHEMA: "dirgha.lab.multi-objective/1";
export type ObjectiveDirection = "maximize" | "minimize";
export interface ObjectiveDefinition {
    readonly name: string;
    readonly direction: ObjectiveDirection;
}
export interface ConstraintDefinition {
    readonly name: string;
    /** For `maximize`, satisfied when value >= threshold. For `minimize`, value <= threshold. */
    readonly direction: ObjectiveDirection;
    readonly threshold: number;
}
export interface MultiObjectiveSpace {
    readonly bounds: Readonly<Record<string, ParameterBound>>;
    readonly objectives: readonly ObjectiveDefinition[];
    readonly constraints?: readonly ConstraintDefinition[];
}
export interface MultiObjectiveEvaluation {
    readonly objectives: Readonly<Record<string, number>>;
    readonly constraints?: Readonly<Record<string, number>>;
}
export type MultiObjectiveEvaluator = (parameters: Readonly<Record<string, number>>) => MultiObjectiveEvaluation;
export interface MultiObjectiveSample {
    readonly parameters: Readonly<Record<string, number>>;
    readonly objectives: Readonly<Record<string, number>>;
    readonly constraints: Readonly<Record<string, number>>;
    readonly feasible: boolean;
    readonly violations: readonly string[];
}
export interface MultiObjectiveOptions {
    /** Number of evaluations to perform. Must be a positive safe integer. */
    readonly budget: number;
    readonly seed?: number;
}
export interface MultiObjectiveReport {
    readonly schema: typeof MULTI_OBJECTIVE_SCHEMA;
    readonly seed: number;
    readonly budget: number;
    readonly evaluated: number;
    readonly feasible: number;
    readonly pareto: readonly MultiObjectiveSample[];
}
/**
 * True when `left` is at least as good as `right` on every objective and
 * strictly better on at least one. Objective values must be finite numbers.
 */
export declare function dominates(left: MultiObjectiveSample, right: MultiObjectiveSample, objectives: readonly ObjectiveDefinition[]): boolean;
/**
 * Return the feasible, non-dominated subset sorted by parameter values. Ties
 * (equal objective vectors) are all kept because neither sample dominates.
 */
export declare function paretoFront(samples: readonly MultiObjectiveSample[], objectives: readonly ObjectiveDefinition[]): MultiObjectiveSample[];
/**
 * Evaluate a deterministic seeded Halton design over `space`, enforce every
 * constraint, and return the Pareto front of feasible samples.
 */
export declare function optimizeMultiObjective(space: MultiObjectiveSpace, evaluate: MultiObjectiveEvaluator, options: MultiObjectiveOptions): MultiObjectiveReport;

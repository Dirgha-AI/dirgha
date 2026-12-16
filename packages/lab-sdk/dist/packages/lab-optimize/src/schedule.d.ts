/**
 * Deterministic parallel-machine scheduling for Dirgha Lab instrument pools.
 *
 * Tasks are scheduled on a pool of interchangeable instrument units. Two list
 * scheduling heuristics are evaluated - longest processing time first (LPT)
 * and input order - and the plan with the smaller makespan is returned. Ties
 * go to LPT, so the result is reproducible. No clock, randomness, I/O, or
 * hardware is involved.
 */
export declare const SCHEDULE_OPTIMIZATION_SCHEMA: "dirgha.lab.schedule-optimization/1";
export interface ScheduleTask {
    readonly task_id: string;
    readonly instrument_id: string;
    /** Positive finite duration in seconds. */
    readonly duration_s: number;
}
export interface ScheduleAssignment {
    readonly task_id: string;
    readonly instrument_id: string;
    readonly starts_at_s: number;
    readonly ends_at_s: number;
}
export interface ScheduleOptimization {
    readonly schema: typeof SCHEDULE_OPTIMIZATION_SCHEMA;
    readonly makespan_s: number;
    readonly assignments: readonly ScheduleAssignment[];
}
export type ScheduleHeuristic = "lpt" | "input-order";
/** Raised when tasks or instrument count cannot produce a schedule. */
export declare class ScheduleOptimizationInputError extends Error {
    readonly errors: readonly string[];
    constructor(errors: readonly string[]);
}
/**
 * Schedule tasks on `instruments` interchangeable units, comparing LPT and
 * input-order list scheduling and returning the plan with the smaller
 * makespan. LPT wins ties.
 */
export declare function optimizeSchedule(tasks: readonly ScheduleTask[], instruments: number): ScheduleOptimization;
/** Structural validation for optimizeSchedule output. */
export declare function validateScheduleOptimization(raw: unknown): string[];

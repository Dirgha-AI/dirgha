/**
 * Deterministic list-scheduling benchmarks over identical lab instruments.
 *
 * Tasks are non-preemptive: each task runs start-to-finish on exactly one
 * instrument. A policy only decides task priority; every task is then placed
 * on the instrument that becomes free first, and ties go to the
 * lexicographically smallest instrument id. All arithmetic is integer-based,
 * so a fixture and policy always produce exactly the same result.
 */
export declare const SCHEDULING_POLICIES: readonly ["fifo", "spt", "lpt"];
export type SchedulingPolicyName = (typeof SCHEDULING_POLICIES)[number];
export interface SchedulingTask {
    readonly task_id: string;
    readonly duration_s: number;
}
export interface SchedulingFixture {
    readonly fixture_id: string;
    readonly instrument_ids: readonly string[];
    readonly tasks: readonly SchedulingTask[];
}
export interface SchedulingAssignment {
    readonly task_id: string;
    readonly instrument_id: string;
    readonly starts_at_s: number;
    readonly ends_at_s: number;
}
export interface SchedulingInstrumentMetrics {
    readonly instrument_id: string;
    readonly busy_s: number;
    readonly idle_s: number;
}
export interface SchedulingResult {
    readonly policy: SchedulingPolicyName;
    readonly makespan_s: number;
    readonly utilization: number;
    readonly total_duration_s: number;
    readonly per_instrument: readonly SchedulingInstrumentMetrics[];
    readonly assignment: readonly SchedulingAssignment[];
}
export interface SchedulingBenchmarkSection {
    readonly fixture: SchedulingFixture;
    readonly results: readonly SchedulingResult[];
    readonly best_makespan_policy: SchedulingPolicyName | null;
}
/**
 * Hand-checked mixed-duration fixture. Two identical instruments run eight
 * tasks totalling 31 s: FIFO finishes at 17 s, SPT at 18 s, LPT at 16 s.
 */
export declare const SCHEDULING_BENCHMARK_FIXTURE: SchedulingFixture;
/** Structural validation for a scheduling fixture. Never throws. */
export declare function validateSchedulingFixture(raw: unknown): string[];
export declare function assertSchedulingFixture(fixture: SchedulingFixture): void;
/**
 * Evaluate one scheduling policy on a fixture. Returns makespan, utilization
 * (busy time over instrument-count times makespan, rounded to 6 decimals),
 * per-instrument busy/idle seconds sorted by instrument id, and the full
 * assignment sorted by start time then task id.
 */
export declare function evaluateSchedulingFixture(fixture: SchedulingFixture, policy: SchedulingPolicyName): SchedulingResult;
/** Evaluate every scheduling policy on a fixture, sorted by policy name. */
export declare function runSchedulingBenchmark(fixture?: SchedulingFixture): SchedulingBenchmarkSection;

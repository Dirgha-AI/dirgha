/**
 * Composite deterministic benchmark report: scheduling, optimization and
 * evidence throughput in one sorted structure.
 *
 * Everything in the report is deterministic except `evidence.elapsed_ms`,
 * which is measured data and must not be asserted on.
 */
import { type EvidenceThroughputResult } from "./evidence-throughput.js";
import { type OptimizationBenchmarkSection } from "./optimization-benchmark.js";
import { type SchedulingBenchmarkSection } from "./scheduling.js";
export declare const LAB_BENCHMARK_REPORT_SCHEMA: "dirgha.lab.benchmark-report/1";
export interface LabBenchmarkReport {
    readonly schema: typeof LAB_BENCHMARK_REPORT_SCHEMA;
    readonly generated_for: string;
    readonly scheduling: SchedulingBenchmarkSection;
    readonly optimization: OptimizationBenchmarkSection;
    readonly evidence: EvidenceThroughputResult;
}
export interface RunLabBenchmarksOptions {
    /** Label naming the consumer of this report. Defaults to "offline". */
    readonly generated_for?: string;
    /** Number of canonical hashes in the evidence micro-benchmark. */
    readonly evidence_operations?: number;
}
/** Run every benchmark once and return the sorted composite report. */
export declare function runLabBenchmarks(options?: RunLabBenchmarksOptions): Promise<LabBenchmarkReport>;
/** Structural validation for a composite benchmark report. Never throws. */
export declare function validateLabBenchmarkReport(raw: unknown): string[];
export declare function assertLabBenchmarkReport(raw: unknown): asserts raw is LabBenchmarkReport;

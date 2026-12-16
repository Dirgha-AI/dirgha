/** Canonical trace and metric comparison for benchmark reproducibility. */
import type { BenchmarkReport } from "./types.js";
export interface ReproducibilityResult {
    readonly ok: boolean;
    readonly identity_matches: boolean;
    readonly experiment_sequences_match: boolean;
    readonly metrics_match: boolean;
    readonly canonical_sequence_sha256_a: string;
    readonly canonical_sequence_sha256_b: string;
    readonly differences: readonly string[];
}
export declare function verifyReproducibility(reportA: BenchmarkReport, reportB: BenchmarkReport): ReproducibilityResult;

/**
 * In-memory evidence-throughput micro-benchmark.
 *
 * Builds a fixed synthetic evidence manifest, then repeatedly canonicalizes
 * and SHA-256 hashes it. `operations` and the digest are deterministic;
 * `elapsed_ms` is measured data and must never be asserted on.
 */
export declare const EVIDENCE_DOCUMENT_ID = "synthetic-evidence-manifest";
export declare const EVIDENCE_RECORD_COUNT = 1024;
export declare const EVIDENCE_THROUGHPUT_OPERATIONS = 32;
export interface EvidenceThroughputResult {
    readonly document_id: string;
    readonly document_bytes: number;
    readonly canonical_sha256: string;
    readonly operations: number;
    readonly elapsed_ms: number;
}
export interface EvidenceThroughputOptions {
    readonly operations?: number;
}
/**
 * Deterministic synthetic evidence document: experiment records with
 * parameters, values, costs, digests and a summary. Same record count always
 * yields the same document.
 */
export declare function createEvidenceDocument(recordCount?: number): Record<string, unknown>;
/**
 * Time `operations` canonical-JSON hashes of the fixed document. The timer
 * covers only the hashing loop; document construction happens first.
 */
export declare function runEvidenceThroughputBenchmark(options?: EvidenceThroughputOptions): EvidenceThroughputResult;

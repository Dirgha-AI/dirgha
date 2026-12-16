/**
 * In-memory evidence-throughput micro-benchmark.
 *
 * Builds a fixed synthetic evidence manifest, then repeatedly canonicalizes
 * and SHA-256 hashes it. `operations` and the digest are deterministic;
 * `elapsed_ms` is measured data and must never be asserted on.
 */

import { performance } from "node:perf_hooks";
import { canonicalJson, sha256 } from "./canonical.js";

export const EVIDENCE_DOCUMENT_ID = "synthetic-evidence-manifest";
export const EVIDENCE_RECORD_COUNT = 1024;
export const EVIDENCE_THROUGHPUT_OPERATIONS = 32;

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

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer`);
}

/**
 * Deterministic synthetic evidence document: experiment records with
 * parameters, values, costs, digests and a summary. Same record count always
 * yields the same document.
 */
export function createEvidenceDocument(recordCount: number = EVIDENCE_RECORD_COUNT): Record<string, unknown> {
  assertPositiveInteger("recordCount", recordCount);
  const records = Array.from({ length: recordCount }, (_, index) => ({
    experiment_id: `experiment-${String(index).padStart(4, "0")}`,
    instrument_id: `instrument-${index % 8}`,
    parameters: { x: (index % 41) / 40, y: (index % 37) / 36 },
    value: ((index * 7919) % 1009) / 1009,
    cost_cents: index % 5,
    raw_sha256: sha256({ record: index, campaign: "benchmark-campaign" }),
    rationale: `synthetic evidence record ${index}`,
  }));
  const values = records.map((record) => record.value);
  return {
    schema: "dirgha.lab.evidence-benchmark/1",
    campaign_id: "benchmark-campaign",
    records,
    summary: {
      record_count: recordCount,
      instrument_count: 8,
      total_cost_cents: records.reduce((sum, record) => sum + record.cost_cents, 0),
      min_value: Math.min(...values),
      max_value: Math.max(...values),
    },
  };
}

/**
 * Time `operations` canonical-JSON hashes of the fixed document. The timer
 * covers only the hashing loop; document construction happens first.
 */
export function runEvidenceThroughputBenchmark(options: EvidenceThroughputOptions = {}): EvidenceThroughputResult {
  const operations = options.operations ?? EVIDENCE_THROUGHPUT_OPERATIONS;
  assertPositiveInteger("operations", operations);

  const document = createEvidenceDocument();
  const canonical = canonicalJson(document);
  const documentBytes = Buffer.byteLength(canonical, "utf8");

  let digest = "";
  const started = performance.now();
  for (let operation = 0; operation < operations; operation += 1) {
    digest = sha256(document);
  }
  const elapsedMs = performance.now() - started;

  return {
    document_id: EVIDENCE_DOCUMENT_ID,
    document_bytes: documentBytes,
    canonical_sha256: digest,
    operations,
    elapsed_ms: Math.round(elapsedMs * 1000) / 1000,
  };
}

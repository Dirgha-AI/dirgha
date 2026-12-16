import { describe, expect, it } from "vitest";
import {
  EVIDENCE_DOCUMENT_ID,
  EVIDENCE_THROUGHPUT_OPERATIONS,
  createEvidenceDocument,
  runEvidenceThroughputBenchmark,
} from "../src/index.js";
import { canonicalJson, sha256 } from "../src/canonical.js";

describe("evidence throughput benchmark", () => {
  it("builds a deterministic synthetic evidence document", () => {
    const first = createEvidenceDocument();
    const second = createEvidenceDocument();
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(first.schema).toBe("dirgha.lab.evidence-benchmark/1");
    const records = first.records as unknown[];
    expect(records).toHaveLength(1024);
    const summary = first.summary as Record<string, unknown>;
    expect(summary.record_count).toBe(1024);
    expect(summary.instrument_count).toBe(8);
    expect(Buffer.byteLength(canonicalJson(first), "utf8")).toBeGreaterThan(100_000);
  });

  it("rejects a non-positive record count", () => {
    expect(() => createEvidenceDocument(0)).toThrow(/recordCount/);
    expect(() => createEvidenceDocument(1.5)).toThrow(/recordCount/);
  });

  it("reports deterministic operations and digest with measured timing as data", () => {
    const result = runEvidenceThroughputBenchmark();
    expect(result.document_id).toBe(EVIDENCE_DOCUMENT_ID);
    expect(result.operations).toBe(EVIDENCE_THROUGHPUT_OPERATIONS);
    expect(result.canonical_sha256).toBe(sha256(createEvidenceDocument()));
    expect(result.document_bytes).toBe(Buffer.byteLength(canonicalJson(createEvidenceDocument()), "utf8"));
    // Timing is measured data: only its shape is asserted, never its magnitude.
    expect(Number.isFinite(result.elapsed_ms)).toBe(true);
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(0);
  });

  it("returns the same digest across repeated runs", () => {
    const first = runEvidenceThroughputBenchmark({ operations: 2 });
    const second = runEvidenceThroughputBenchmark({ operations: 2 });
    expect(second.canonical_sha256).toBe(first.canonical_sha256);
    expect(second.operations).toBe(2);
    expect(second.document_bytes).toBe(first.document_bytes);
  });

  it("rejects malformed operation counts", () => {
    expect(() => runEvidenceThroughputBenchmark({ operations: 0 })).toThrow(/operations/);
    expect(() => runEvidenceThroughputBenchmark({ operations: -3 })).toThrow(/operations/);
    expect(() => runEvidenceThroughputBenchmark({ operations: 2.5 })).toThrow(/operations/);
  });
});

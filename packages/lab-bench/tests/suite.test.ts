import { describe, expect, it } from "vitest";
import {
  LAB_BENCHMARK_REPORT_SCHEMA,
  assertLabBenchmarkReport,
  runLabBenchmarks,
  validateLabBenchmarkReport,
  type LabBenchmarkReport,
} from "../src/index.js";

const SHA256_HEX = /^[a-f0-9]{64}$/;

describe("runLabBenchmarks", () => {
  it("returns the documented composite report shape", async () => {
    const report = await runLabBenchmarks({ evidence_operations: 2 });
    expect(Object.keys(report)).toEqual(["schema", "generated_for", "scheduling", "optimization", "evidence"]);
    expect(report.schema).toBe(LAB_BENCHMARK_REPORT_SCHEMA);
    expect(report.schema).toBe("dirgha.lab.benchmark-report/1");
    expect(report.generated_for).toBe("offline");
    expect(report.scheduling.results.map((result) => result.policy)).toEqual(["fifo", "lpt", "spt"]);
    expect(report.optimization.objectives.map((entry) => entry.objective_id)).toEqual(["quadratic-2d", "rosenbrock-2d"]);
    expect(report.evidence.operations).toBe(2);
    expect(report.evidence.canonical_sha256).toMatch(SHA256_HEX);
    expect(validateLabBenchmarkReport(report)).toEqual([]);
    expect(() => assertLabBenchmarkReport(report)).not.toThrow();
  });

  it("produces identical scheduling and optimization output across runs", async () => {
    const first = await runLabBenchmarks({ evidence_operations: 2 });
    const second = await runLabBenchmarks({ evidence_operations: 2 });
    expect(second.scheduling).toEqual(first.scheduling);
    expect(second.optimization).toEqual(first.optimization);
    expect(second.evidence.canonical_sha256).toBe(first.evidence.canonical_sha256);
    expect(second.evidence.operations).toBe(first.evidence.operations);
    expect(second.evidence.document_bytes).toBe(first.evidence.document_bytes);
    // elapsed_ms is measured data and is deliberately not compared.
  });

  it("honors generated_for", async () => {
    const report = await runLabBenchmarks({ generated_for: "workcell-a", evidence_operations: 1 });
    expect(report.generated_for).toBe("workcell-a");
    await expect(runLabBenchmarks({ generated_for: "  " })).rejects.toThrow(/generated_for/);
  });
});

describe("validateLabBenchmarkReport", () => {
  async function report(): Promise<LabBenchmarkReport> {
    return runLabBenchmarks({ evidence_operations: 1 });
  }

  it("rejects non-objects and the wrong schema", async () => {
    expect(validateLabBenchmarkReport(null)).toEqual(["benchmark report must be an object"]);
    const valid = await report();
    expect(validateLabBenchmarkReport({ ...valid, schema: "dirgha.lab.benchmark-report/2" })).toContain(
      "schema must be dirgha.lab.benchmark-report/1",
    );
  });

  it("rejects unsorted or inconsistent scheduling results", async () => {
    const valid = await report();
    const reversed = { ...valid, scheduling: { ...valid.scheduling, results: [...valid.scheduling.results].reverse() } };
    expect(validateLabBenchmarkReport(reversed)).toContain("scheduling.results must be sorted by unique policy");

    const wrongBest = { ...valid, scheduling: { ...valid.scheduling, best_makespan_policy: "fifo" } };
    expect(validateLabBenchmarkReport(wrongBest)).toContain(
      "scheduling.best_makespan_policy must name the result with the smallest makespan",
    );
  });

  it("rejects a malformed scheduling fixture", async () => {
    const valid = await report();
    const tampered = {
      ...valid,
      scheduling: {
        ...valid.scheduling,
        fixture: { fixture_id: "", instrument_ids: ["a", "a"], tasks: [{ task_id: "t", duration_s: 0 }] },
      },
    };
    const errors = validateLabBenchmarkReport(tampered);
    expect(errors).toContain("scheduling.fixture: fixture_id must be a non-empty string");
    expect(errors).toContain("scheduling.fixture: instrument_ids[1] must be unique");
    expect(errors).toContain("scheduling.fixture: tasks[0].duration_s must be a positive safe integer");
  });

  it("rejects malformed optimization and evidence sections", async () => {
    const valid = await report();
    const unsortedSeeds = { ...valid, optimization: { ...valid.optimization, seeds: [11, 7] } };
    expect(validateLabBenchmarkReport(unsortedSeeds)).toContain("optimization.seeds must be strictly ascending");

    const badHash = {
      ...valid,
      optimization: {
        ...valid.optimization,
        objectives: valid.optimization.objectives.map((entry) => ({
          ...entry,
          results: entry.results.map((result) => ({ ...result, reproducibility_sha256: "not-a-hash" })),
        })),
      },
    };
    expect(validateLabBenchmarkReport(badHash)).toContain(
      "optimization.objectives[0].results[0].reproducibility_sha256 must be lowercase sha256 hex",
    );

    const badEvidence = { ...valid, evidence: { ...valid.evidence, operations: 0, elapsed_ms: -1 } };
    const evidenceErrors = validateLabBenchmarkReport(badEvidence);
    expect(evidenceErrors).toContain("evidence.operations must be a positive safe integer");
    expect(evidenceErrors).toContain("evidence.elapsed_ms must be a non-negative finite number");
  });

  it("throws through the assertion helper", async () => {
    const valid = await report();
    expect(() => assertLabBenchmarkReport({ ...valid, generated_for: "" })).toThrow(/invalid benchmark report/);
  });
});

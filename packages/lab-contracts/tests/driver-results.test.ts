import { describe, expect, it } from "vitest";
import { validateDriverExecuteResult, validateDriverReadResult } from "../src/index.js";

const artifact = { sha256: "b".repeat(64), media_type: "application/json" };
const observation = {
  schema: "dirgha.lab.observation/1",
  observation_id: "observation-1",
  experiment_id: "experiment-1",
  sample_id: "sample-1",
  instrument_id: "instrument-1",
  occurred_at: "2026-01-01T00:00:00.000Z",
  unit: "C",
  value: 42,
  raw_artifact: artifact,
  qc: "pass",
  provenance: "simulated",
};

describe("driver result validators", () => {
  it("accepts valid read and execute results", () => {
    expect(validateDriverReadResult({ observations: [observation], artifacts: [artifact], metadata: { ok: true } })).toEqual([]);
    expect(validateDriverExecuteResult({ status: "succeeded", observations: [observation], artifacts: [artifact] })).toEqual([]);
  });

  it("accepts structured execute failures", () => {
    expect(validateDriverExecuteResult({ status: "failed", observations: [], artifacts: [], error: { code: "FAILED", message: "failed" } })).toEqual([]);
  });

  it("rejects unknown execute statuses", () => {
    expect(validateDriverExecuteResult({ status: "done", observations: [], artifacts: [] }).join(" ")).toContain("status is unknown");
  });

  it("rejects malformed observations and artifacts", () => {
    const errors = validateDriverReadResult({ observations: [{ ...observation, value: Number.NaN }], artifacts: [{ sha256: "bad" }] });
    expect(errors.join(" ")).toContain("value must be a finite number");
    expect(errors.join(" ")).toContain("sha256");
  });

  it("rejects malformed execute errors", () => {
    expect(validateDriverExecuteResult({ status: "failed", observations: [], artifacts: [], error: { code: "", message: "" } }).join(" ")).toContain("error.code");
  });

  it("rejects non-object results and metadata", () => {
    expect(validateDriverReadResult(null)).toEqual(["driver read result must be an object"]);
    expect(validateDriverExecuteResult({ status: "succeeded", observations: [], artifacts: [], metadata: [] }).join(" ")).toContain("metadata must be an object");
  });
});

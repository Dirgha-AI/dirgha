import { describe, expect, it } from "vitest";
import type {
  CalibrationRecord,
  CompiledAction,
  DriverExecuteResult,
  DriverHealth,
  DriverIdentity,
  DriverReadResult,
  LabCapability,
  LabDriver,
} from "../../lab-contracts/src/index.js";
import {
  runDriverConformance,
  runSimulatedDriverConformance,
  validateDriverConformanceReport,
  type DriverConformanceReport,
} from "../src/index.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");
const ARTIFACT = { sha256: "a".repeat(64), media_type: "application/json" };

function capability(provenance: "real" | "simulated" = "simulated"): LabCapability {
  return {
    schema: "dirgha.lab-capability/1",
    instrument_id: "test-instrument",
    kind: "test-driver",
    actions: [{ name: "dispense", effect: "physical", risk: "moderate", reversible: false }],
    limits: {},
    health: "healthy",
    provenance,
  };
}

function action(): CompiledAction {
  return {
    id: "test-dispense",
    capability: "dispense",
    instrument_id: "test-instrument",
    parameters: { sample_id: "sample-1", volume_ul: 10 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: ["test only"],
  };
}

function fakeDriver(overrides: Partial<LabDriver> = {}): LabDriver {
  const identity: DriverIdentity = { instrument_id: "test-instrument", kind: "test-driver" };
  const health: DriverHealth = { state: "healthy", checked_at: NOW.toISOString(), message: "ready" };
  const calibration: CalibrationRecord = {
    instrument_id: "test-instrument",
    status: "valid",
    calibrated_at: "2025-12-01T00:00:00.000Z",
    valid_until: "2027-01-01T00:00:00.000Z",
  };
  return {
    name: "test-driver",
    mode: "supervised",
    identify: async () => identity,
    health: async () => health,
    capabilities: () => capability(),
    calibration: async () => calibration,
    read: async (): Promise<DriverReadResult> => ({ observations: [], artifacts: [] }),
    execute: async (): Promise<DriverExecuteResult> => ({ status: "succeeded", observations: [], artifacts: [ARTIFACT] }),
    stop: async () => {},
    ...overrides,
  };
}

function check(report: DriverConformanceReport, id: string) {
  return report.checks.find((entry) => entry.id === id);
}

describe("driver conformance suite", () => {
  it("passes the simulated liquid handler and always stops it", async () => {
    const report = await runSimulatedDriverConformance("simulated-liquid-handler");
    expect(report.passed).toBe(true);
    expect(report.summary).toEqual({ total: 7, passed: 7, failed: 0, skipped: 0 });
    expect(check(report, "execute:conformance-dispense")?.status).toBe("passed");
    expect(check(report, "stop")?.status).toBe("passed");
    expect(validateDriverConformanceReport(report)).toEqual([]);
  });

  it("passes the simulated plate reader and validates its observations", async () => {
    const report = await runSimulatedDriverConformance("simulated-plate-reader");
    expect(report.passed).toBe(true);
    expect(check(report, "execute:conformance-measure")?.details).toContain("2 observation(s)");
  });

  it("is deterministic for the built-in vectors", async () => {
    const first = await runSimulatedDriverConformance("simulated-plate-reader");
    const second = await runSimulatedDriverConformance("simulated-plate-reader");
    expect(second).toEqual(first);
  });

  it("fails closed and skips execution when identity is invalid", async () => {
    let executed = false;
    const report = await runDriverConformance(fakeDriver({
      identify: async () => ({ instrument_id: "", kind: "test-driver" }),
      execute: async () => { executed = true; return { status: "succeeded", observations: [], artifacts: [] }; },
    }), { actions: [action()], now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "identity")?.status).toBe("failed");
    expect(check(report, "read")?.status).toBe("skipped");
    expect(check(report, "execute:test-dispense")?.status).toBe("skipped");
    expect(executed).toBe(false);
    expect(check(report, "stop")?.status).toBe("passed");
  });

  it("rejects unhealthy and degraded drivers", async () => {
    const report = await runDriverConformance(fakeDriver({
      health: async () => ({ state: "degraded", checked_at: NOW.toISOString(), message: "degraded" }),
    }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "health")?.status).toBe("failed");
  });

  it("rejects expired calibration", async () => {
    const report = await runDriverConformance(fakeDriver({
      calibration: async () => ({ instrument_id: "test-instrument", status: "valid", valid_until: "2025-12-31T00:00:00.000Z" }),
    }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "calibration")?.details?.join(" ")).toContain("expired");
  });

  it("rejects capability and identity mismatches", async () => {
    const report = await runDriverConformance(fakeDriver({
      identify: async () => ({ instrument_id: "other-instrument", kind: "test-driver" }),
    }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "capabilities")?.details?.join(" ")).toContain("does not match");
  });

  it("rejects malformed read results", async () => {
    const report = await runDriverConformance(fakeDriver({
      read: async () => ({ observations: [], artifacts: [{ sha256: "bad" }] }),
    }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "read")?.details?.join(" ")).toContain("sha256");
  });

  it("rejects failed execute vectors", async () => {
    const report = await runDriverConformance(fakeDriver({
      execute: async () => ({ status: "failed", observations: [], artifacts: [], error: { code: "FAILED", message: "failed" } }),
    }), { actions: [action()], now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "execute:test-dispense")?.details).toContain("execute status is failed; expected succeeded");
  });

  it("skips physical actions on real instruments without approval", async () => {
    let executed = false;
    const driver = fakeDriver({ capabilities: () => capability("real") });
    const originalExecute = driver.execute;
    driver.execute = async (value) => { executed = true; return originalExecute(value); };
    const report = await runDriverConformance(driver, { actions: [action()], now: () => NOW });
    expect(report.passed).toBe(true);
    expect(check(report, "execute:test-dispense")?.status).toBe("skipped");
    expect(executed).toBe(false);
  });

  it("executes physical actions on real instruments only with explicit approval", async () => {
    let executed = false;
    const driver = fakeDriver({ capabilities: () => capability("real") });
    const originalExecute = driver.execute;
    driver.execute = async (value) => { executed = true; return originalExecute(value); };
    const report = await runDriverConformance(driver, {
      actions: [action()],
      allowPhysicalExecution: true,
      approvalRef: "APPROVAL-123",
      now: () => NOW,
    });
    expect(report.passed).toBe(true);
    expect(report.summary).toEqual({ total: 7, passed: 7, failed: 0, skipped: 0 });
    expect(new Set(report.checks.map((entry) => entry.id)).size).toBe(report.checks.length);
    expect(check(report, "execute:test-dispense")?.status).toBe("passed");
    expect(executed).toBe(true);
  });

  it("fails when stop fails", async () => {
    const report = await runDriverConformance(fakeDriver({ stop: async () => { throw new Error("stop failed"); } }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "stop")?.details).toContain("stop failed");
  });

  it("captures thrown driver errors without aborting the report", async () => {
    const report = await runDriverConformance(fakeDriver({ read: async () => { throw new Error("read failed"); } }), { now: () => NOW });
    expect(report.passed).toBe(false);
    expect(check(report, "read")?.details).toContain("read failed");
    expect(check(report, "stop")?.status).toBe("passed");
  });

  it("rejects inconsistent reports", () => {
    const report = {
      schema: "dirgha.lab.driver-conformance/1",
      driver: { name: "x", mode: "supervised", instrument_id: "i", kind: "k" },
      passed: true,
      summary: { total: 1, passed: 0, failed: 1, skipped: 0 },
      checks: [{ id: "x", name: "x", status: "failed", details: [] }],
    };
    expect(validateDriverConformanceReport(report).join(" ")).toContain("passed must match");
  });
});

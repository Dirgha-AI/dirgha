import { describe, expect, it } from "vitest";
import type { CalibrationRecord, CompiledAction } from "../../lab-contracts/src/index.js";
import {
  SILA2_INSTRUMENT_ID,
  Sila2Driver,
  type Sila2RequestFrame,
  type Sila2ResponseFrame,
  type Sila2Transport,
} from "../../lab-drivers/src/index.js";
import { runDriverConformance, validateDriverConformanceReport } from "../src/index.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");
const clock = () => new Date(NOW);

const CALIBRATION: CalibrationRecord = {
  instrument_id: SILA2_INSTRUMENT_ID,
  status: "valid",
  calibrated_at: "2025-12-01T00:00:00.000Z",
  valid_until: "2027-01-01T00:00:00.000Z",
  evidence_sha256: "d".repeat(64),
};

const DESCRIPTORS = [
  { name: "measure", effect: "read" as const, risk: "low" as const, reversible: true },
  { name: "dispense", effect: "physical" as const, risk: "moderate" as const, reversible: false },
];

class RecordedSila2Fixture implements Sila2Transport {
  readonly frames: Sila2RequestFrame[] = [];

  async send(frame: Sila2RequestFrame): Promise<Sila2ResponseFrame> {
    this.frames.push(structuredClone(frame));
    if (frame.operation === "describe") return { status: "ok", payload: { model: "Fixture instrument", firmware: "1.0.0", serial: "fixture-1" } };
    if (frame.operation === "status") return { status: "ok", payload: { state: "healthy", message: "fixture ready" } };
    if (frame.operation === "read") return { status: "ok", payload: { observations: [], artifacts: [] } };
    if (frame.operation === "command" && frame.command === "measure") return { status: "ok", payload: { measured: true } };
    if (frame.operation === "command" && frame.command === "dispense") return { status: "ok", payload: { dispensed: true } };
    if (frame.operation === "command" && frame.command === "safety_stop") return { status: "ok", payload: { stopped: true } };
    return { status: "error", error: { code: "UNKNOWN_OPERATION", message: "unsupported fixture frame" } };
  }
}

function measureAction(): CompiledAction {
  return {
    id: "conformance-measure",
    capability: "measure",
    instrument_id: SILA2_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1" },
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: ["fixture transport only"],
  };
}

function dispenseAction(): CompiledAction {
  return {
    id: "conformance-dispense",
    capability: "dispense",
    instrument_id: SILA2_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1", volume_ul: 10 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: ["fixture transport only"],
  };
}

describe("driver conformance against the SiLA 2 fixture transport", () => {
  it("passes read and approved physical vectors over recorded frames with no network", async () => {
    const fixture = new RecordedSila2Fixture();
    const driver = new Sila2Driver({
      endpoint: "https://sila.example",
      mode: "supervised",
      transport: fixture,
      calibration: CALIBRATION,
      descriptors: DESCRIPTORS,
      allow_supervised_physical: true,
      clock,
    });
    const report = await runDriverConformance(driver, {
      now: clock,
      readParameters: { sample_id: "sample-1" },
      actions: [measureAction(), dispenseAction()],
      allowPhysicalExecution: true,
      approvalRef: "approval-conformance-1",
    });
    expect(report.passed).toBe(true);
    expect(report.summary).toEqual({ total: 8, passed: 8, failed: 0, skipped: 0 });
    expect(validateDriverConformanceReport(report)).toEqual([]);
    expect(fixture.frames.map((frame) => `${frame.operation}:${frame.command ?? ""}`)).toEqual([
      "describe:",
      "status:",
      "read:",
      "command:measure",
      "command:dispense",
      "command:safety_stop",
    ]);
    expect(fixture.frames.find((frame) => frame.command === "dispense")?.metadata).toMatchObject({
      approval_ref: "approval-conformance-1",
    });
  });

  it("skips physical vectors without explicit approval and never sends the physical frame", async () => {
    const fixture = new RecordedSila2Fixture();
    const driver = new Sila2Driver({
      endpoint: "https://sila.example",
      mode: "supervised",
      transport: fixture,
      calibration: CALIBRATION,
      descriptors: DESCRIPTORS,
      allow_supervised_physical: true,
      clock,
    });
    const report = await runDriverConformance(driver, {
      now: clock,
      actions: [measureAction(), dispenseAction()],
    });
    expect(report.passed).toBe(true);
    expect(report.summary).toMatchObject({ failed: 0, skipped: 1 });
    expect(fixture.frames.some((frame) => frame.command === "dispense")).toBe(false);
  });
});

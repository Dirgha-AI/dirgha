import { describe, expect, it } from "vitest";
import {
  validateCalibrationRecord,
  validateCapability,
  validateDriverHealth,
  validateDriverIdentity,
  validateObservation,
  type CompiledAction,
} from "../../../packages/lab-contracts/src/index.js";
import {
  runDriverConformance,
  validateDriverConformanceReport,
} from "../../../packages/lab-conformance/src/index.js";
import {
  READ_TEMPERATURE_ACTION,
  TEMPERATURE_LOGGER_INSTRUMENT_ID,
  TemperatureLoggerDriver,
} from "../src/index.js";

const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");
const clock = (): Date => new Date(FIXED_NOW);

function readAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "conformance-read-1",
    capability: READ_TEMPERATURE_ACTION,
    instrument_id: TEMPERATURE_LOGGER_INSTRUMENT_ID,
    parameters: { sample_id: "conformance-sample" },
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: ["conformance environment only"],
    ...overrides,
  };
}

describe("TemperatureLoggerDriver template", () => {
  it("reports a valid identity and a healthy capability manifest", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const identity = await driver.identify();
    const health = await driver.health();
    const capability = driver.capabilities();

    expect(validateDriverIdentity(identity)).toEqual([]);
    expect(validateDriverHealth(health)).toEqual([]);
    expect(validateCapability(capability)).toEqual([]);
    expect(health.state).toBe("healthy");
    expect(capability.instrument_id).toBe(identity.instrument_id);
    expect(capability.kind).toBe(identity.kind);
    expect(capability.actions.map((action) => action.name)).toEqual([READ_TEMPERATURE_ACTION]);
    expect(capability.provenance).toBe("simulated");
  });

  it("serves a current, valid calibration record", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const calibration = await driver.calibration();

    expect(validateCalibrationRecord(calibration)).toEqual([]);
    expect(calibration.status).toBe("valid");
    expect(calibration.instrument_id).toBe(TEMPERATURE_LOGGER_INSTRUMENT_ID);
    expect(Date.parse(calibration.valid_until!)).toBeGreaterThan(FIXED_NOW.getTime());
  });

  it("returns a deterministic, contract-valid temperature observation", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const first = await driver.read({ sample_id: "sample-a", simulated_c: 37.5 });
    const second = await driver.read({ sample_id: "sample-a", simulated_c: 37.5 });

    expect(first.observations).toHaveLength(1);
    const observation = first.observations[0]!;
    expect(validateObservation(observation)).toEqual([]);
    expect(observation.instrument_id).toBe(TEMPERATURE_LOGGER_INSTRUMENT_ID);
    expect(observation.value).toBe(37.5);
    expect(observation.provenance).toBe("simulated");
    expect(second.observations[0]).toEqual(observation);
  });

  it("executes the declared read_temperature action", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const result = await driver.execute(readAction({ parameters: { sample_id: "sample-b", simulated_c: 22.25 } }));

    expect(result.status).toBe("succeeded");
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]!.instrument_id).toBe(TEMPERATURE_LOGGER_INSTRUMENT_ID);
    expect(result.observations[0]!.value).toBe(22.25);
    expect(result.artifacts).toHaveLength(1);
  });

  it("refuses an unsupported action with a typed failure", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const result = await driver.execute(readAction({ capability: "calibrate" }));

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect(result.observations).toEqual([]);
  });

  it("refuses action metadata that does not match the declared capability", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const result = await driver.execute(readAction({ risk: "moderate" }));

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
  });

  it("passes the conformance suite and emits a valid report", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    const report = await runDriverConformance(driver, {
      now: clock,
      readParameters: { sample_id: "conformance-sample" },
      actions: [readAction()],
    });

    expect(report.passed).toBe(true);
    expect(validateDriverConformanceReport(report)).toEqual([]);
    expect(report.summary.failed).toBe(0);
    expect(report.checks.map((check) => check.id)).toEqual([
      "identity",
      "health",
      "capabilities",
      "calibration",
      "read",
      "execute:conformance-read-1",
      "stop",
    ]);
  });

  it("fails conformance when calibration is expired", async () => {
    const driver = new TemperatureLoggerDriver({
      clock,
      calibration: {
        instrument_id: TEMPERATURE_LOGGER_INSTRUMENT_ID,
        status: "expired",
        calibrated_at: "2025-01-01T00:00:00.000Z",
        valid_until: "2025-06-01T00:00:00.000Z",
      },
    });
    const report = await runDriverConformance(driver, { now: clock, readParameters: { sample_id: "conformance-sample" } });

    expect(report.passed).toBe(false);
    expect(validateDriverConformanceReport(report)).toEqual([]);
    expect(report.checks.find((check) => check.id === "calibration")?.status).toBe("failed");
    expect(report.checks.find((check) => check.id === "read")?.status).toBe("skipped");
  });

  it("keeps stop idempotent and refuses work afterwards", async () => {
    const driver = new TemperatureLoggerDriver({ clock });
    await driver.stop();
    await expect(driver.stop()).resolves.toBeUndefined();

    await expect(driver.read()).rejects.toThrow("driver is stopped");
    const result = await driver.execute(readAction());
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("DRIVER_STOPPED");
  });

  it("rejects invalid constructor input before any work is possible", () => {
    expect(() => new TemperatureLoggerDriver({ clock, instrument_id: " " })).toThrow(TypeError);
    expect(() => new TemperatureLoggerDriver({ clock, default_temperature_c: 500 })).toThrow(RangeError);
    expect(
      () =>
        new TemperatureLoggerDriver({
          clock,
          calibration: {
            instrument_id: "different-instrument",
            status: "valid",
            valid_until: "2027-01-01T00:00:00.000Z",
          },
        }),
    ).toThrow("Calibration instrument_id does not match driver");
  });
});

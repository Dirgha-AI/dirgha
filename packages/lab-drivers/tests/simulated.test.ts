import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  validateCalibrationRecord,
  validateCapability,
  validateDriverHealth,
  validateDriverIdentity,
  validateObservation,
  type CalibrationRecord,
  type CompiledAction,
} from "../../lab-contracts/src/index.js";
import {
  LIQUID_HANDLER_MAX_VOLUME_UL,
  LIQUID_HANDLER_MIN_VOLUME_UL,
  SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID,
  SIMULATED_PLATE_READER_INSTRUMENT_ID,
  SimulatedLiquidHandler,
  SimulatedPlateReader,
} from "../src/simulated.js";

const NOW = new Date("2026-12-15T12:00:00.000Z");
const clock = () => new Date(NOW);

function liquidAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "dispense-1",
    capability: "dispense",
    instrument_id: SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1", volume_ul: 25 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: [],
    ...overrides,
  };
}

function measureAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "measure-1",
    capability: "measure",
    instrument_id: SIMULATED_PLATE_READER_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1" },
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: [],
    ...overrides,
  };
}

function calibration(instrumentId: string): CalibrationRecord {
  return {
    instrument_id: instrumentId,
    status: "valid",
    calibrated_at: "2026-12-01T00:00:00.000Z",
    valid_until: "2027-12-01T00:00:00.000Z",
    evidence_sha256: "a".repeat(64),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("SimulatedLiquidHandler", () => {
  it("advertises only simulated moderate physical liquid commands", () => {
    const driver = new SimulatedLiquidHandler({ clock });
    const capability = driver.capabilities();
    expect(driver.name).toBe("simulated-liquid-handler");
    expect(driver.mode).toBe("supervised");
    expect(validateCapability(capability)).toEqual([]);
    expect(capability).toMatchObject({
      instrument_id: SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID,
      kind: "simulated-liquid-handler",
      health: "healthy",
      provenance: "simulated",
      limits: { min_volume_ul: LIQUID_HANDLER_MIN_VOLUME_UL, max_volume_ul: LIQUID_HANDLER_MAX_VOLUME_UL },
    });
    expect(capability.actions).toEqual([
      { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
      { name: "transfer", effect: "physical", risk: "moderate", reversible: false },
      { name: "wash", effect: "physical", risk: "moderate", reversible: false },
    ]);
  });

  it("returns valid identity and health using the injected clock", async () => {
    const driver = new SimulatedLiquidHandler({ clock });
    const identity = await driver.identify();
    const health = await driver.health();
    expect(validateDriverIdentity(identity)).toEqual([]);
    expect(validateDriverHealth(health)).toEqual([]);
    expect(identity).toMatchObject({ instrument_id: SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID, kind: "simulated-liquid-handler" });
    expect(health).toEqual({ state: "healthy", checked_at: NOW.toISOString(), message: expect.any(String) });
  });

  it("returns a valid default calibration with valid_until", async () => {
    const result = await new SimulatedLiquidHandler({ clock }).calibration();
    expect(validateCalibrationRecord(result)).toEqual([]);
    expect(result).toMatchObject({ instrument_id: SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID, status: "valid" });
    expect(result.valid_until).toBeDefined();
    expect(Date.parse(result.valid_until!)).toBeGreaterThan(NOW.getTime());
  });

  it("returns a copy of configured calibration and rejects missing valid_until", async () => {
    const configured = calibration(SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID);
    const driver = new SimulatedLiquidHandler({ clock, calibration: configured });
    const result = await driver.calibration();
    expect(result).toEqual(configured);
    expect(result).not.toBe(configured);
    expect(() => new SimulatedLiquidHandler({
      clock,
      calibration: { instrument_id: SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID, status: "valid" },
    })).toThrow(/valid_until/);
  });

  it.each(["dispense", "transfer", "wash"])("executes %s without fabricating observations", async (capability) => {
    const result = await new SimulatedLiquidHandler({ clock }).execute(liquidAction({ capability }));
    expect(result).toMatchObject({ status: "succeeded", observations: [], artifacts: [{ media_type: "application/json" }] });
    expect(result.artifacts[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects wrong instrument, unsupported capability, and mismatched action metadata", async () => {
    const driver = new SimulatedLiquidHandler({ clock });
    expect((await driver.execute(liquidAction({ instrument_id: "other" }))).error?.code).toBe("INSTRUMENT_MISMATCH");
    expect((await driver.execute(liquidAction({ capability: "unknown" }))).error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect((await driver.execute(liquidAction({ effect: "read" }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
    expect((await driver.execute(liquidAction({ risk: "low" }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
    expect(driver.commands).toEqual([]);
  });

  it.each([undefined, "", "   ", 42])("rejects invalid sample_id %j", async (sample_id) => {
    const result = await new SimulatedLiquidHandler({ clock }).execute(liquidAction({ parameters: { sample_id, volume_ul: 25 } }));
    expect(result).toMatchObject({ status: "failed", observations: [], artifacts: [], error: { code: "SAMPLE_ID_REQUIRED" } });
  });

  it.each([undefined, "25", Number.NaN, Number.POSITIVE_INFINITY])("rejects non-finite volume_ul %j", async (volume_ul) => {
    const result = await new SimulatedLiquidHandler({ clock }).execute(liquidAction({ parameters: { sample_id: "sample-1", volume_ul } }));
    expect(result.error?.code).toBe("VOLUME_UL_INVALID");
  });

  it.each([0, 0.09, 1000.01])("rejects out-of-range volume_ul %s", async (volume_ul) => {
    const result = await new SimulatedLiquidHandler({ clock }).execute(liquidAction({ parameters: { sample_id: "sample-1", volume_ul } }));
    expect(result.error?.code).toBe("VOLUME_UL_OUT_OF_RANGE");
  });

  it.each([LIQUID_HANDLER_MIN_VOLUME_UL, LIQUID_HANDLER_MAX_VOLUME_UL])("accepts inclusive volume bound %s", async (volume_ul) => {
    const result = await new SimulatedLiquidHandler({ clock }).execute(liquidAction({ parameters: { sample_id: "sample-1", volume_ul } }));
    expect(result.status).toBe("succeeded");
  });

  it("returns a deterministic canonical artifact hash", async () => {
    const driver = new SimulatedLiquidHandler({ clock });
    const action = liquidAction();
    const first = await driver.execute(action);
    const second = await driver.execute(action);
    const canonical = '{"action_id":"dispense-1","capability":"dispense","instrument_id":"simulated-liquid-handler","sample_id":"sample-1","volume_ul":25}';
    const expected = createHash("sha256").update(canonical).digest("hex");
    expect(first.artifacts).toEqual([{ sha256: expected, media_type: "application/json" }]);
    expect(second.artifacts).toEqual(first.artifacts);
  });

  it("tracks accepted commands, replaces the active command, and clears it on stop", async () => {
    const driver = new SimulatedLiquidHandler({ clock });
    const first = liquidAction();
    const second = liquidAction({ id: "wash-1", capability: "wash" });
    await driver.execute(first);
    expect(driver.activeCommand).toEqual(first);
    await driver.execute(second);
    expect(driver.commands).toEqual([first, second]);
    expect(driver.activeCommand).toEqual(second);
    await driver.stop();
    expect(driver.activeCommand).toBeUndefined();
    expect(driver.commands).toEqual([first, second]);
  });

  it("reads status without observations or fabricated artifacts", async () => {
    expect(await new SimulatedLiquidHandler({ clock }).read()).toMatchObject({ observations: [], artifacts: [] });
  });
});

describe("SimulatedPlateReader", () => {
  it("advertises a simulated low-risk reversible measure capability", () => {
    const driver = new SimulatedPlateReader({ clock });
    const capability = driver.capabilities();
    expect(driver.mode).toBe("supervised");
    expect(validateCapability(capability)).toEqual([]);
    expect(capability).toMatchObject({ instrument_id: SIMULATED_PLATE_READER_INSTRUMENT_ID, provenance: "simulated", health: "healthy" });
    expect(capability.actions).toEqual([{ name: "measure", effect: "read", risk: "low", reversible: true }]);
  });

  it("returns valid identity, health, and calibration using the injected clock", async () => {
    const driver = new SimulatedPlateReader({ clock });
    expect(validateDriverIdentity(await driver.identify())).toEqual([]);
    expect(await driver.health()).toMatchObject({ state: "healthy", checked_at: NOW.toISOString() });
    const record = await driver.calibration();
    expect(validateCalibrationRecord(record)).toEqual([]);
    expect(record).toMatchObject({ instrument_id: SIMULATED_PLATE_READER_INSTRUMENT_ID, status: "valid" });
    expect(record.valid_until).toBeDefined();
  });

  it("uses configured sample_tm values and marks observations simulated", async () => {
    const driver = new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 37.5 }, experiment_id: "exp-1" });
    const result = await driver.execute(measureAction());
    expect(result.status).toBe("succeeded");
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]).toMatchObject({
      schema: "dirgha.lab.observation/1",
      observation_id: "measure-1:1",
      experiment_id: "exp-1",
      sample_id: "sample-1",
      instrument_id: SIMULATED_PLATE_READER_INSTRUMENT_ID,
      occurred_at: NOW.toISOString(),
      unit: "C",
      value: 37.5,
      qc: "pass",
      provenance: "simulated",
    });
    expect(validateObservation(result.observations[0])).toEqual([]);
    expect(result.artifacts).toEqual([result.observations[0]?.raw_artifact]);
  });

  it("uses tm_c for an unknown sample and gives sample_tm precedence", async () => {
    const driver = new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 37.5 } });
    const explicit = await driver.execute(measureAction({ parameters: { sample_id: "unknown", tm_c: 4.2 } }));
    expect(explicit.observations[0]).toMatchObject({ sample_id: "unknown", value: 4.2, metadata: { value_source: "tm_c" } });
    const configured = await driver.execute(measureAction({ parameters: { sample_id: "sample-1", tm_c: 99 } }));
    expect(configured.observations[0]).toMatchObject({ value: 37.5, metadata: { value_source: "sample_tm" } });
  });

  it("returns deterministic observations and canonical sample+value hashes", async () => {
    const driver = new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 37.5 } });
    const action = measureAction();
    const first = await driver.execute(action);
    const second = await driver.execute(action);
    const expected = createHash("sha256").update('{"sample_id":"sample-1","value":37.5}').digest("hex");
    expect(first.observations[0]?.raw_artifact).toEqual({ sha256: expected, media_type: "application/json" });
    expect(second).toEqual(first);
  });

  it("returns the requested number of uniquely identified replicate observations", async () => {
    const result = await new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 37.5 } }).execute(
      measureAction({ parameters: { sample_id: "sample-1", replicate: 3 } }),
    );
    expect(result.observations).toHaveLength(3);
    expect(result.observations.map((observation) => observation.observation_id)).toEqual(["measure-1:1", "measure-1:2", "measure-1:3"]);
    expect(result.observations.map((observation) => observation.metadata?.replicate)).toEqual([1, 2, 3]);
    expect(new Set(result.observations.map((observation) => observation.raw_artifact.sha256)).size).toBe(1);
    for (const observation of result.observations) expect(validateObservation(observation)).toEqual([]);
  });

  it("fails closed for an unknown sample without tm_c", async () => {
    const result = await new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 37.5 } }).execute(
      measureAction({ parameters: { sample_id: "missing" } }),
    );
    expect(result).toMatchObject({ status: "failed", observations: [], artifacts: [], error: { code: "UNKNOWN_SAMPLE" } });
  });

  it.each([undefined, "", "   ", 42])("rejects invalid sample_id %j", async (sample_id) => {
    const result = await new SimulatedPlateReader({ clock }).execute(measureAction({ parameters: { sample_id, tm_c: 20 } }));
    expect(result.error?.code).toBe("SAMPLE_ID_REQUIRED");
  });

  it.each(["37", Number.NaN, Number.POSITIVE_INFINITY, null])("rejects invalid tm_c %j", async (tm_c) => {
    const result = await new SimulatedPlateReader({ clock }).execute(measureAction({ parameters: { sample_id: "sample-1", tm_c } }));
    expect(result.error?.code).toBe("TM_C_INVALID");
  });

  it.each([0, -1, 1.5, 1001, "2"])("rejects invalid replicate %j", async (replicate) => {
    const result = await new SimulatedPlateReader({ clock }).execute(measureAction({ parameters: { sample_id: "sample-1", tm_c: 20, replicate } }));
    expect(result.error?.code).toBe("REPLICATE_INVALID");
  });

  it("rejects wrong instrument and mismatched read metadata", async () => {
    const driver = new SimulatedPlateReader({ clock });
    expect((await driver.execute(measureAction({ instrument_id: "other" }))).error?.code).toBe("INSTRUMENT_MISMATCH");
    expect((await driver.execute(measureAction({ effect: "physical" }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
  });

  it("requires calibration valid_until and a matching instrument", () => {
    expect(() => new SimulatedPlateReader({
      clock,
      calibration: { instrument_id: SIMULATED_PLATE_READER_INSTRUMENT_ID, status: "valid" },
    })).toThrow(/valid_until/);
    expect(() => new SimulatedPlateReader({ clock, calibration: calibration(SIMULATED_LIQUID_HANDLER_INSTRUMENT_ID) })).toThrow(/does not match/);
  });

  it("supports offline reads through the LabDriver read method", async () => {
    const result = await new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 22 } }).read({ sample_id: "sample-1", replicate: 2 });
    expect(result.observations).toHaveLength(2);
    expect(result.observations.every((observation) => observation.value === 22)).toBe(true);
  });

  it("rejects invalid configured sample temperatures", () => {
    expect(() => new SimulatedPlateReader({ clock, sample_tm: { bad: Number.NaN } })).toThrow(/finite temperatures/);
  });
});

describe("simulated drivers offline boundary", () => {
  it("never calls fetch for identity, health, calibration, reads, execute, or stop", async () => {
    const fetchMock = vi.fn(() => { throw new Error("Network access is forbidden"); });
    vi.stubGlobal("fetch", fetchMock);
    const liquid = new SimulatedLiquidHandler({ clock });
    const reader = new SimulatedPlateReader({ clock, sample_tm: { "sample-1": 20 } });
    for (const driver of [liquid, reader]) {
      await driver.identify();
      await driver.health();
      await driver.calibration();
      await driver.read({ sample_id: "sample-1", tm_c: 20 });
      await driver.stop();
    }
    await liquid.execute(liquidAction());
    await reader.execute(measureAction());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a clock that does not return a valid Date", () => {
    expect(() => new SimulatedLiquidHandler({ clock: () => new Date("invalid") })).toThrow(/clock/);
    expect(() => new SimulatedPlateReader({ clock: () => new Date("invalid") })).toThrow(/clock/);
  });
});

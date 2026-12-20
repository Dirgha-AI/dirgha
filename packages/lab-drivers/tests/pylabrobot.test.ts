import { describe, expect, it } from "vitest";
import type { CompiledAction } from "../../lab-contracts/src/index.js";
import {
  PYLABROBOT_INSTRUMENT_ID,
  PyLabRobotDriver,
  probePyLabRobot,
  type PyLabRobotProbe,
} from "../src/index.js";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const clock = () => new Date(NOW);

function dispenseAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "dispense-1",
    capability: "dispense",
    instrument_id: PYLABROBOT_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1", volume_ul: 10 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: [],
    ...overrides,
  };
}

const availableProbe: PyLabRobotProbe = () => ({ available: true, version: "0.2.0" });
const missingProbe: PyLabRobotProbe = () => ({ available: false, error: "PyLabRobot backend not installed" });

describe("PyLabRobot Python probe", () => {
  it("maps command runner outcomes to honest probe results", () => {
    expect(probePyLabRobot(() => ({ status: 0, stdout: "0.2.0\n" }))).toEqual({ available: true, version: "0.2.0" });
    expect(probePyLabRobot(() => ({ status: 1, stderr: "ModuleNotFoundError" }))).toEqual({
      available: false,
      error: "PyLabRobot backend not installed",
    });
    expect(probePyLabRobot(() => ({ status: 0, stdout: "   \n" }))).toMatchObject({ available: false });
    expect(probePyLabRobot(() => ({ status: null, error: new Error("spawn python3 ENOENT") }))).toMatchObject({
      available: false,
      error: expect.stringContaining("ENOENT"),
    });
    expect(probePyLabRobot(() => { throw new Error("runner exploded"); })).toEqual({ available: false, error: "runner exploded" });
  });

  it("returns a structured result from the real probe without throwing", () => {
    const result = probePyLabRobot();
    expect(typeof result.available).toBe("boolean");
    if (!result.available) expect(typeof result.error).toBe("string");
  });
});

describe("PyLabRobotDriver honest unavailable and safety", () => {
  it("reports unavailable when the backend is not installed and refuses execution", async () => {
    let probeCalls = 0;
    const driver = new PyLabRobotDriver({
      mode: "supervised",
      probe: () => { probeCalls += 1; return missingProbe(); },
      clock,
      allow_supervised_physical: true,
    });
    expect(await driver.connect()).toMatchObject({ state: "unavailable", message: "PyLabRobot backend not installed" });
    expect(await driver.health()).toMatchObject({ state: "unavailable", message: "PyLabRobot backend not installed" });
    expect(driver.capabilities()).toMatchObject({ health: "unavailable", provenance: "real" });
    expect((await driver.execute(dispenseAction(), { approval_ref: "approval-1" })).error?.code).toBe("BACKEND_UNAVAILABLE");
    await expect(driver.read()).rejects.toThrow("BACKEND_UNAVAILABLE");
    expect((await driver.status()).state).toBe("unavailable");
    expect(probeCalls).toBe(1);
  });

  it("detects an available backend and still refuses unreviewed physical execution", async () => {
    const driver = new PyLabRobotDriver({ mode: "supervised", probe: availableProbe, clock });
    expect(await driver.connect()).toMatchObject({
      state: "connected",
      metadata: { backend: "pylabrobot", version: "0.2.0" },
    });
    expect(await driver.identify()).toMatchObject({
      instrument_id: PYLABROBOT_INSTRUMENT_ID,
      kind: "pylabrobot",
      firmware: "pylabrobot-0.2.0",
    });
    expect(await driver.health()).toMatchObject({ state: "healthy" });
    expect(driver.capabilities().health).toBe("healthy");
    expect(driver.descriptors().map((descriptor) => descriptor.name)).toEqual([
      "read_status",
      "safety_stop",
      "dispense",
      "transfer",
      "wash",
    ]);
    expect((await driver.execute(dispenseAction(), { approval_ref: "approval-1" })).error?.code).toBe("PHYSICAL_OPT_IN_REQUIRED");

    const optedIn = new PyLabRobotDriver({
      mode: "supervised",
      probe: availableProbe,
      clock,
      allow_supervised_physical: true,
    });
    expect((await optedIn.execute(dispenseAction())).error?.code).toBe("APPROVAL_REF_REQUIRED");
    expect((await optedIn.execute(dispenseAction(), { approval_ref: "approval-1" })).error?.code).toBe("PYLABROBOT_EXECUTION_UNSUPPORTED");
  });

  it("never probes or actuates from shadow execute", async () => {
    let probeCalls = 0;
    const driver = new PyLabRobotDriver({
      probe: () => { probeCalls += 1; return availableProbe(); },
      clock,
      allow_supervised_physical: true,
    });
    expect(driver.mode).toBe("shadow");
    const result = await driver.execute(dispenseAction(), { approval_ref: "approval-1" });
    expect(result).toMatchObject({ status: "failed", error: { code: "SHADOW_MODE_NO_ACTUATION" } });
    await driver.stop();
    expect(driver.isStoppedLocally()).toBe(true);
    expect(probeCalls).toBe(0);
  });
});

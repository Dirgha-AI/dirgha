/** Offline shadow-workcell tests. No driver execute path may be called. */

import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  LAB_PROTOCOL_SCHEMA,
  WORKCELL_SCHEMA,
  type CalibrationRecord,
  type CompiledAction,
  type DriverExecuteResult,
  type DriverHealth,
  type DriverIdentity,
  type DriverReadResult,
  type LabCapability,
  type LabDriver,
  type LabProtocol,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { Sila2Driver, type Sila2RequestFrame, type Sila2ResponseFrame, type Sila2Transport } from "../../lab-drivers/src/index.js";
import { ResourceScheduler, WorkcellRegistry } from "../../lab-ops/src/index.js";
import { ShadowWorkcell } from "../src/index.js";

const NOW = new Date("2026-12-15T00:00:00Z");
const TEST_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const SEAL = { scheme: "ed25519-v1" as const, key: TEST_PRIVATE_KEY, keyId: "test-key" };

function capability(): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "reader-1",
    kind: "plate_reader",
    actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
    limits: {},
    health: "healthy",
    provenance: "real",
  };
}

function workcell(): LabWorkcell {
  return { schema: WORKCELL_SCHEMA, workcell_id: "cell-1", instruments: [capability()], provenance: "real" };
}

function protocol(): LabProtocol {
  return {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: "assay-1",
    version: "1.0.0",
    name: "Shadow assay",
    steps: [{ id: "measure-1", action: "measure", instrument: "reader-1", parameters: {}, max_duration_s: 2 }],
    parameters: {},
    hazards: ["low"],
    stop_conditions: ["operator_stop"],
  };
}

class FakeDriver implements LabDriver {
  readonly name = "fake";
  readonly mode = "shadow" as const;
  executeCalls = 0;
  constructor(
    private readonly identityValue: DriverIdentity = { instrument_id: "reader-1", kind: "plate_reader" },
    private readonly healthValue: DriverHealth = { state: "healthy", checked_at: NOW.toISOString(), message: "ready" },
    private readonly calibrationValue: CalibrationRecord = { instrument_id: "reader-1", status: "valid", calibrated_at: NOW.toISOString(), valid_until: "2027-01-01T00:00:00Z" },
  ) {}
  async identify() { return this.identityValue; }
  async health() { return this.healthValue; }
  capabilities() { return capability(); }
  async calibration() { return this.calibrationValue; }
  async read(): Promise<DriverReadResult> { return { observations: [], artifacts: [] }; }
  async execute(_action: CompiledAction): Promise<DriverExecuteResult> {
    this.executeCalls += 1;
    return { status: "succeeded", observations: [], artifacts: [] };
  }
  async stop() {}
}

async function setup(driver = new FakeDriver()) {
  const registry = new WorkcellRegistry();
  await registry.register(driver);
  const scheduler = new ResourceScheduler();
  const shadow = new ShadowWorkcell(registry, scheduler, () => NOW);
  return { driver, registry, scheduler, shadow };
}

describe("ShadowWorkcell", () => {
  it("compiles, simulates, checks readiness, seals evidence and never actuates", async () => {
    const { driver, scheduler, shadow } = await setup();
    const report = await shadow.run({ campaign_id: "campaign-1", protocol: protocol(), workcell: workcell(), seal: SEAL });
    expect(report.ok).toBe(true);
    expect(report.compiled?.actions).toHaveLength(1);
    expect(report.simulation?.ok).toBe(true);
    expect(report.readiness).toHaveLength(1);
    expect(report.verification).toMatchObject({ ok: true, trust: "ed25519-v1" });
    expect(report.evidence?.receipt.key_id).toBe("test-key");
    expect(driver.executeCalls).toBe(0);
    expect(scheduler.listForInstrument("reader-1")[0]?.state).toBe("released");
  });

  it("fails closed for unhealthy instruments without actuation", async () => {
    const { driver, shadow } = await setup(new FakeDriver(
      { instrument_id: "reader-1", kind: "plate_reader" },
      { state: "unavailable", checked_at: NOW.toISOString(), message: "offline" },
    ));
    const report = await shadow.run({ campaign_id: "campaign-1", protocol: protocol(), workcell: workcell() });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("unavailable");
    expect(driver.executeCalls).toBe(0);
  });

  it("fails closed for missing calibration", async () => {
    const { shadow } = await setup(new FakeDriver(
      { instrument_id: "reader-1", kind: "plate_reader" },
      { state: "healthy", checked_at: NOW.toISOString(), message: "ready" },
      { instrument_id: "reader-1", status: "missing" },
    ));
    const report = await shadow.run({ campaign_id: "campaign-1", protocol: protocol(), workcell: workcell() });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("not calibrated");
  });

  it("refuses unknown capabilities at compile time", async () => {
    const { shadow } = await setup();
    const base = protocol();
    const bad = { ...base, steps: [{ ...base.steps[0]!, action: "unknown" }] };
    const report = await shadow.run({ campaign_id: "campaign-1", protocol: bad, workcell: workcell() });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("UNKNOWN_ACTION");
  });

  it("records injected simulation faults and does not reserve or actuate", async () => {
    const { driver, scheduler, shadow } = await setup();
    const report = await shadow.run({
      campaign_id: "campaign-1",
      protocol: protocol(),
      workcell: workcell(),
      simulation_options: { faults: [{ type: "timeout", action_id: "measure-1", duration_s: 0.5 }] },
    });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("injected timeout fault");
    expect(scheduler.listForInstrument("reader-1")).toEqual([]);
    expect(driver.executeCalls).toBe(0);
  });

  it("refuses scheduler conflicts and releases partial reservations", async () => {
    const { scheduler, shadow } = await setup();
    scheduler.reserve({ campaign_id: "other", instrument_id: "reader-1", starts_at: NOW.toISOString(), ends_at: "2026-12-15T00:01:00Z" });
    const report = await shadow.run({ campaign_id: "campaign-1", protocol: protocol(), workcell: workcell() });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("already reserved");
  });

  it("supports HMAC-sealed evidence", async () => {
    const { shadow } = await setup();
    const report = await shadow.run({
      campaign_id: "campaign-1",
      protocol: protocol(),
      workcell: workcell(),
      seal: { scheme: "hmac-sha256-dev", key: "test-key" },
    });
    expect(report.ok).toBe(true);
    expect(report.verification).toMatchObject({ ok: true, trust: "hmac-sha256-dev" });
  });

  it("defaults to Ed25519 and refuses unsigned evidence unless explicitly opted in", async () => {
    const { shadow } = await setup();
    const missingKey = await shadow.run({ campaign_id: "campaign-1", protocol: protocol(), workcell: workcell() });
    expect(missingKey.ok).toBe(false);
    expect(missingKey.errors.join(" ")).toMatch(/Ed25519 sealing requires/);
    const explicit = await shadow.run({
      campaign_id: "campaign-1",
      protocol: protocol(),
      workcell: workcell(),
      seal: { scheme: "unsigned-dev" },
    });
    expect(explicit.ok).toBe(true);
    expect(explicit.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
  });

  it("rejects malformed campaign input without throwing", async () => {
    const { shadow } = await setup();
    const report = await shadow.run({ campaign_id: "", protocol: protocol(), workcell: workcell() });
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("campaign_id must be a non-empty string");
  });

  it("keeps a shadow-mode SiLA 2 adapter transport silent across the whole run", async () => {
    const frames: Sila2RequestFrame[] = [];
    const spy: Sila2Transport = {
      async send(frame: Sila2RequestFrame): Promise<Sila2ResponseFrame> {
        frames.push(frame);
        return { status: "ok", payload: {} };
      },
    };
    const driver = new Sila2Driver({
      endpoint: "https://sila.example",
      instrument_id: "reader-1",
      kind: "plate_reader",
      transport: spy,
      clock: () => NOW,
      descriptors: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
      calibration: {
        instrument_id: "reader-1",
        status: "valid",
        calibrated_at: NOW.toISOString(),
        valid_until: "2027-01-01T00:00:00Z",
      },
    });
    const registry = new WorkcellRegistry();
    await registry.register(driver);
    const scheduler = new ResourceScheduler();
    const shadow = new ShadowWorkcell(registry, scheduler, () => NOW);
    const report = await shadow.run({ campaign_id: "campaign-sila-shadow", protocol: protocol(), workcell: workcell(), seal: SEAL });
    expect(report.ok).toBe(true);
    expect(report.verification?.ok).toBe(true);
    expect(driver.mode).toBe("shadow");
    expect(frames).toEqual([]);
    expect(scheduler.listForInstrument("reader-1")[0]?.state).toBe("released");
  });
});

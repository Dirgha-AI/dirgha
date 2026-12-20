/** Offline supervised-assay tests using deterministic simulated drivers. */

import { describe, expect, it } from "vitest";
import {
  LAB_PROTOCOL_SCHEMA,
  WORKCELL_SCHEMA,
  type LabProtocol,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { SimulatedLiquidHandler, SimulatedPlateReader } from "../../lab-drivers/src/index.js";
import { InventoryStore, ResourceScheduler, WorkcellRegistry } from "../../lab-ops/src/index.js";
import { SupervisedWorkcell } from "../src/index.js";

const NOW = new Date("2026-12-15T00:00:00Z");
const TEST_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const SEAL = { scheme: "ed25519-v1" as const, key: TEST_PRIVATE_KEY, keyId: "test-key" };

function protocol(volume = 20, includeMeasure = true): LabProtocol {
  return {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: "thermostability-v1",
    version: "1.0.0",
    name: "Thermostability assay",
    steps: [
      { id: "dispense-1", action: "dispense", instrument: "simulated-liquid-handler", parameters: { sample_id: "sample-1", volume_ul: volume }, max_duration_s: 1, hazard: "moderate" },
      ...(includeMeasure ? [{ id: "measure-1", action: "measure", instrument: "simulated-plate-reader", parameters: { sample_id: "sample-1", replicate: 3 }, max_duration_s: 1 }] : []),
    ],
    parameters: {},
    hazards: ["moderate"],
    stop_conditions: ["operator_stop", "instrument_fault"],
  };
}

async function setup() {
  const liquid = new SimulatedLiquidHandler({ clock: () => NOW });
  const reader = new SimulatedPlateReader({ sample_tm: { "sample-1": 62.4 }, clock: () => NOW });
  const workcell: LabWorkcell = {
    schema: WORKCELL_SCHEMA,
    workcell_id: "cell-1",
    instruments: [liquid.capabilities(), reader.capabilities()],
    provenance: "simulated",
  };
  const registry = new WorkcellRegistry();
  await registry.register(liquid);
  await registry.register(reader);
  const scheduler = new ResourceScheduler();
  const inventory = new InventoryStore();
  inventory.registerSample({ sample_id: "sample-1", kind: "protein", quantity: 1, unit: "vial" });
  const supervised = new SupervisedWorkcell(registry, scheduler, inventory, () => NOW);
  return { liquid, reader, workcell, registry, scheduler, inventory, supervised };
}

describe("SupervisedWorkcell", () => {
  it("runs an approved thermostability assay and seals verifiable evidence", async () => {
    const { liquid, workcell, supervised, scheduler, inventory } = await setup();
    const report = await supervised.run({
      campaign_id: "campaign-1",
      approval_ref: "approval-1",
      protocol: protocol(),
      workcell,
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: true }],
      seal: SEAL,
    });
    expect(report.ok).toBe(true);
    expect(report.assay?.qc.passed).toBe(true);
    expect(report.observations).toHaveLength(3);
    expect(report.verification).toMatchObject({ ok: true, trust: "ed25519-v1" });
    expect(report.evidence?.receipt.key_id).toBe("test-key");
    expect(liquid.commands).toHaveLength(1);
    expect(scheduler.listForInstrument("simulated-liquid-handler")[0]?.state).toBe("released");
    expect(inventory.available("sample-1")).toBe(1);
  });

  it("refuses execution without an approval reference", async () => {
    const { workcell, supervised } = await setup();
    const report = await supervised.run({ campaign_id: "campaign-1", approval_ref: "", protocol: protocol(), workcell });
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("approval_ref is required for supervised execution");
  });

  it("refuses unknown samples before actuation", async () => {
    const { liquid, workcell, supervised } = await setup();
    const report = await supervised.run({ campaign_id: "campaign-1", approval_ref: "approval-1", protocol: protocol(), workcell, seal: SEAL });
    expect(report.ok).toBe(true);
    const bad = protocol();
    const steps = [{ ...bad.steps[0]!, parameters: { sample_id: "missing", volume_ul: 20 } }, bad.steps[1]!];
    const report2 = await supervised.run({ campaign_id: "campaign-2", approval_ref: "approval-1", protocol: { ...bad, steps }, workcell });
    expect(report2.ok).toBe(false);
    expect(report2.errors.join(" ")).toContain("unknown sample");
    expect(liquid.commands).toHaveLength(1);
  });

  it("stops on driver failure and releases reservations", async () => {
    const { workcell, supervised, scheduler, inventory } = await setup();
    const report = await supervised.run({ campaign_id: "campaign-1", approval_ref: "approval-1", protocol: protocol(2000), workcell });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("VOLUME_UL_OUT_OF_RANGE");
    expect(scheduler.listForInstrument("simulated-liquid-handler")[0]?.state).toBe("released");
    expect(inventory.available("sample-1")).toBe(1);
  });

  it("requires observations for every sample", async () => {
    const { workcell, supervised } = await setup();
    const report = await supervised.run({ campaign_id: "campaign-1", approval_ref: "approval-1", protocol: protocol(20, false), workcell });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("no observations");
  });

  it("supports HMAC-sealed campaign evidence", async () => {
    const { workcell, supervised } = await setup();
    const report = await supervised.run({
      campaign_id: "campaign-1",
      approval_ref: "approval-1",
      protocol: protocol(),
      workcell,
      seal: { scheme: "hmac-sha256-dev", key: "test-key" },
    });
    expect(report.ok).toBe(true);
    expect(report.verification).toMatchObject({ ok: true, trust: "hmac-sha256-dev" });
  });

  it("defaults to Ed25519 and accepts explicit unsigned-dev development opt-in", async () => {
    const { workcell, supervised } = await setup();
    const missingKey = await supervised.run({
      campaign_id: "campaign-1",
      approval_ref: "approval-1",
      protocol: protocol(),
      workcell,
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: true }],
    });
    expect(missingKey.ok).toBe(false);
    expect(missingKey.errors.join(" ")).toMatch(/Ed25519 sealing requires/);
    const explicit = await supervised.run({
      campaign_id: "campaign-2",
      approval_ref: "approval-1",
      protocol: protocol(),
      workcell,
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: true }],
      seal: { scheme: "unsigned-dev" },
    });
    expect(explicit.ok).toBe(true);
    expect(explicit.verification).toMatchObject({ ok: true, trust: "unsigned-dev" });
  });

  it("refuses scheduler conflicts before actuation", async () => {
    const { workcell, supervised, scheduler, liquid } = await setup();
    scheduler.reserve({ campaign_id: "other", instrument_id: "simulated-liquid-handler", starts_at: NOW.toISOString(), ends_at: "2026-12-15T00:01:00Z" });
    const report = await supervised.run({ campaign_id: "campaign-1", approval_ref: "approval-1", protocol: protocol(), workcell });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("already reserved");
    expect(liquid.commands).toEqual([]);
  });

  it("returns failed QC for failed controls while preserving evidence", async () => {
    const { workcell, supervised } = await setup();
    const report = await supervised.run({
      campaign_id: "campaign-1",
      approval_ref: "approval-1",
      protocol: protocol(),
      workcell,
      controls: [{ control_id: "control-1", expected: "pass", observed: "fail", passed: false }],
      seal: SEAL,
    });
    expect(report.ok).toBe(false);
    expect(report.assay?.qc.passed).toBe(false);
    expect(report.verification?.ok).toBe(true);
  });
});

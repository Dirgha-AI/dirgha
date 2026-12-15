/** Offline, deterministic acceptance tests for the lab simulator. */

import { describe, expect, it } from "vitest";
import {
  COMPILED_PROTOCOL_SCHEMA,
  LAB_CAPABILITY_SCHEMA,
  WORKCELL_SCHEMA,
  type CompiledAction,
  type CompiledProtocol,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import {
  WorkcellSimulator,
  canonicalJson,
  simulateCompiledProtocol,
  verifyEventTrace,
} from "../src/index.js";

const SHA = "a".repeat(64);

function action(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "read-1",
    capability: "measure",
    instrument_id: "reader-1",
    parameters: { mode: "fluorescence" },
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: [],
    max_duration_s: 2,
    ...overrides,
  };
}

function protocol(actions: readonly CompiledAction[] = [action()]): CompiledProtocol {
  return {
    schema: COMPILED_PROTOCOL_SCHEMA,
    source: { protocol_id: "assay-1", version: "1.0.0", sha256: SHA },
    actions,
    required_instruments: ["reader-1"],
    estimated_duration_s: actions.reduce((total, entry) => total + (entry.max_duration_s ?? 1), 0),
    warnings: [],
  };
}

function capability(overrides: Partial<LabCapability> = {}): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "reader-1",
    kind: "plate_reader",
    actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
    limits: {},
    health: "healthy",
    provenance: "simulated",
    ...overrides,
  };
}

function workcell(instruments: readonly LabCapability[] = [capability()]): LabWorkcell {
  return {
    schema: WORKCELL_SCHEMA,
    workcell_id: "cell-1",
    instruments,
    provenance: "simulated",
  };
}

describe("simulateCompiledProtocol", () => {
  it("simulates a valid protocol and tracks action, instrument, and time state", () => {
    const report = simulateCompiledProtocol(protocol(), workcell());
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.simulated).toBe(true);
    expect(report.events.map((event) => event.type)).toEqual(["action_started", "action_succeeded"]);
    expect(report.events.map((event) => event.status)).toEqual(["running", "succeeded"]);
    expect(report.state).toMatchObject({
      status: "succeeded",
      active_action_id: null,
      completed_action_ids: ["read-1"],
      failed_action_ids: [],
      elapsed_s: 2,
      instruments: { "reader-1": { health: "healthy", status: "idle", active_action_id: null } },
    });
    expect(report.observed_duration_s).toBe(2);
    expect(report.estimated_duration_s).toBe(2);
    expect(verifyEventTrace(report.events)).toEqual([]);
  });

  it("fails closed when a required instrument is missing", () => {
    const report = simulateCompiledProtocol(protocol(), workcell([capability({ instrument_id: "other-reader" })]));
    expect(report.ok).toBe(false);
    expect(report.errors.join("\n")).toContain("missing instrument");
    expect(report.events).toEqual([]);
    expect(report.observed_duration_s).toBe(0);
  });

  it("fails closed for unavailable and other unhealthy instruments", () => {
    for (const health of ["unavailable", "degraded", "unknown"] as const) {
      const report = simulateCompiledProtocol(protocol(), workcell([capability({ health })]));
      expect(report.ok).toBe(false);
      expect(report.errors.join("\n")).toContain(`is ${health}`);
      expect(report.state.instruments["reader-1"]?.status).toBe("unavailable");
    }
  });

  it("applies a timeout fault by action id and records the configured duration", () => {
    const report = simulateCompiledProtocol(protocol(), workcell(), {
      faults: [{ type: "timeout", action_id: "read-1", duration_s: 0.5 }],
    });
    expect(report.ok).toBe(false);
    expect(report.state.failed_action_ids).toEqual(["read-1"]);
    expect(report.observed_duration_s).toBe(0.5);
    expect(report.errors.join("\n")).toContain("injected timeout fault");
    expect(report.events.at(-1)?.details).toMatchObject({ fault: "timeout", duration_s: 0.5 });
  });

  it("applies a parameter fault by action id", () => {
    const report = simulateCompiledProtocol(protocol(), workcell(), {
      faults: [{ type: "parameter_out_of_range", action_id: "read-1" }],
    });
    expect(report.ok).toBe(false);
    expect(report.state.failed_action_ids).toEqual(["read-1"]);
    expect(report.errors.join("\n")).toContain("parameter_out_of_range");
  });

  it("applies an instrument fault and keeps later actions on that instrument failed", () => {
    const compiled = protocol([
      action({ id: "first" }),
      action({ id: "second" }),
      action({ id: "other", instrument_id: "reader-2" }),
    ]);
    const cell = workcell([
      capability(),
      capability({ instrument_id: "reader-2" }),
    ]);
    const report = simulateCompiledProtocol({ ...compiled, required_instruments: ["reader-1", "reader-2"] }, cell, {
      faults: [{ type: "unavailable", instrument_id: "reader-1" }],
    });
    expect(report.ok).toBe(false);
    expect(report.state.failed_action_ids).toEqual(["first", "second"]);
    expect(report.state.completed_action_ids).toEqual(["other"]);
    expect(report.state.instruments["reader-1"]?.health).toBe("unavailable");
  });

  it("rejects duplicate action ids using the shared validator", () => {
    const report = simulateCompiledProtocol(protocol([action(), action()]), workcell());
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("protocol: actions[1].id must be unique");
    expect(report.events).toEqual([]);
  });

  it("rejects an invalid protocol schema and non-JSON parameters without throwing", () => {
    const badSchema = { ...protocol(), schema: "not-a-protocol" } as unknown as CompiledProtocol;
    expect(simulateCompiledProtocol(badSchema, workcell()).errors.join("\n")).toContain("schema must be");
    const badParameters = protocol([action({ parameters: { value: Number.NaN } })]);
    const report = simulateCompiledProtocol(badParameters, workcell());
    expect(report.ok).toBe(false);
    expect(report.errors.join("\n")).toContain("finite, acyclic JSON");
    expect(simulateCompiledProtocol(null as unknown as CompiledProtocol, workcell()).ok).toBe(false);
  });

  it("produces byte-identical deterministic traces for identical inputs", () => {
    const first = simulateCompiledProtocol(protocol(), workcell());
    const second = simulateCompiledProtocol(protocol(), workcell());
    expect(canonicalJson(first)).toBe(canonicalJson(second));
    expect(first.events.map((event) => event.hash)).toEqual(second.events.map((event) => event.hash));
  });

  it("detects event content tampering and broken chain links", () => {
    const report = simulateCompiledProtocol(protocol(), workcell());
    const tampered = JSON.parse(JSON.stringify(report.events)) as typeof report.events;
    (tampered[0] as { elapsed_s: number }).elapsed_s = 99;
    expect(verifyEventTrace(tampered).join("\n")).toContain("hash does not match");
    const relinked = JSON.parse(JSON.stringify(report.events)) as typeof report.events;
    (relinked[1] as { previous_hash: string }).previous_hash = "0".repeat(64);
    expect(verifyEventTrace(relinked).join("\n")).toContain("previous_hash is inconsistent");
  });

  it("rejects physical low-risk actions through the shared validator", () => {
    const compiled = protocol([action({ effect: "physical", risk: "low", reversible: false })]);
    const report = simulateCompiledProtocol(compiled, workcell());
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("protocol: actions[0].physical actions require moderate or higher risk");
  });

  it("enforces max_duration_s as a simulated wall-clock cap", () => {
    const report = simulateCompiledProtocol(protocol([
      action({ id: "first", max_duration_s: 3 }),
      action({ id: "second", max_duration_s: 3 }),
      action({ id: "third", max_duration_s: 3 }),
    ]), workcell(), { max_duration_s: 4 });
    expect(report.ok).toBe(false);
    expect(report.observed_duration_s).toBe(4);
    expect(report.state.status).toBe("stopped");
    expect(report.state.completed_action_ids).toEqual(["first"]);
    expect(report.state.failed_action_ids).toEqual(["second"]);
    expect(report.events.at(-1)?.type).toBe("simulation_stopped");
    expect(report.events.at(-1)?.details.reason).toBe("max_duration_s reached");
  });

  it("validates capability-declared parameter bounds and enums", () => {
    const declared = capability({
      actions: [{
        name: "measure", effect: "read", risk: "low", reversible: true,
        parameters: { volume: { minimum: 1, maximum: 5 }, mode: { enum: ["fluorescence"] } },
      }],
    });
    expect(simulateCompiledProtocol(protocol([action({ parameters: { volume: 0 } })]), workcell([declared])).ok).toBe(false);
    expect(simulateCompiledProtocol(protocol([action({ parameters: { mode: "absorbance" } })]), workcell([declared])).ok).toBe(false);
    expect(simulateCompiledProtocol(protocol([action({ parameters: { volume: 3 } })]), workcell([declared])).ok).toBe(true);
  });

  it("rejects unknown capabilities and mismatched action metadata", () => {
    const compiled = protocol([action({ capability: "unknown" })]);
    expect(simulateCompiledProtocol(compiled, workcell()).errors.join("\n")).toContain("unknown capability");
    const mismatch = protocol([action({ reversible: false })]);
    expect(simulateCompiledProtocol(mismatch, workcell()).errors.join("\n")).toContain("does not match capability");
  });

  it("canonicalizes nested object keys without reordering arrays", () => {
    expect(canonicalJson({ z: 1, a: { d: 2, c: 3 }, list: [{ b: 1, a: 2 }] }))
      .toBe('{"a":{"c":3,"d":2},"list":[{"a":2,"b":1}],"z":1}');
    expect(() => canonicalJson({ value: undefined })).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
  });
});

describe("WorkcellSimulator", () => {
  it("exposes pending -> running -> succeeded through step and observe", () => {
    const simulator = new WorkcellSimulator(protocol(), workcell());
    expect(simulator.observe().status).toBe("idle");
    expect(simulator.report().state.completed_action_ids).toEqual([]);
    simulator.step();
    expect(simulator.observe()).toMatchObject({ status: "running", active_action_id: "read-1" });
    expect(simulator.observe().instruments["reader-1"]?.active_action_id).toBe("read-1");
    simulator.step();
    expect(simulator.observe()).toMatchObject({ status: "succeeded", active_action_id: null, elapsed_s: 2 });
    expect(simulator.report().ok).toBe(true);
  });

  it("reset restores initial state and clears manually injected faults", () => {
    const simulator = new WorkcellSimulator(protocol(), workcell());
    simulator.injectFault({ type: "timeout", action_id: "read-1", duration_s: 1 });
    simulator.run();
    expect(simulator.report().ok).toBe(false);
    simulator.reset();
    expect(simulator.observe()).toMatchObject({ status: "idle", active_action_id: null, elapsed_s: 0 });
    expect(simulator.report().events).toEqual([]);
    expect(simulator.run().ok).toBe(true);
  });

  it("rejects invalid injected faults", () => {
    const simulator = new WorkcellSimulator(protocol(), workcell());
    expect(() => simulator.injectFault({ type: "timeout" })).toThrow(TypeError);
    expect(() => simulator.injectFault({ type: "timeout", action_id: "missing" })).toThrow(TypeError);
    expect(() => simulator.injectFault({ type: "unavailable", action_id: "read-1", duration_s: 1 })).toThrow(TypeError);
  });

  it("returns defensive snapshots from observe and report", () => {
    const simulator = new WorkcellSimulator(protocol(), workcell());
    const state = simulator.observe();
    (state.instruments["reader-1"] as { health: string }).health = "unavailable";
    expect(simulator.observe().instruments["reader-1"]?.health).toBe("healthy");
    simulator.run();
    const report = simulator.report();
    (report.events as unknown as unknown[]).pop();
    expect(simulator.report().events).toHaveLength(2);
  });
});

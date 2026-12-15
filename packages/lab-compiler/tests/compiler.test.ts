import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  LAB_PROTOCOL_SCHEMA,
  validateCompiledProtocol,
  type LabCapability,
  type LabCapabilityAction,
  type LabProtocol,
  type LabProtocolStep,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../src/index.js";

function step(overrides: Partial<LabProtocolStep> = {}): LabProtocolStep {
  return { id: "read-1", action: "measure", instrument: "spectrometer", parameters: {}, ...overrides };
}

function protocol(steps: readonly LabProtocolStep[] = [step()]): LabProtocol {
  return {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: "protocol-1",
    version: "1.0.0",
    name: "Test protocol",
    steps,
    parameters: {},
    hazards: ["low"],
    stop_conditions: ["operator stops run"],
  };
}

function capability(overrides: Partial<LabCapability> = {}): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "spectrometer",
    kind: "spectrometer",
    actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
    limits: {},
    health: "healthy",
    provenance: "simulated",
    ...overrides,
  };
}

function workcell(instruments: readonly LabCapability[] = [capability()]): LabWorkcell {
  return { schema: "dirgha.lab.workcell/1", workcell_id: "workcell-1", instruments, provenance: "simulated" };
}

function compileInvalid(value: unknown): ReturnType<typeof compileProtocol> {
  return compileProtocol(value as LabProtocol, workcell());
}

describe("compileProtocol", () => {
  it("compiles a valid protocol and preserves bound fields", () => {
    const input = protocol([step({
      parameters: { sample: "A" },
      preconditions: ["lid closed"],
      max_duration_s: 7,
    })]);
    const result = compileProtocol(input, workcell());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.protocol?.actions).toEqual([{
      id: "read-1",
      capability: "measure",
      instrument_id: "spectrometer",
      parameters: { sample: "A" },
      effect: "read",
      risk: "low",
      reversible: true,
      preconditions: ["lid closed"],
      max_duration_s: 7,
    }]);
    expect(result.protocol?.required_instruments).toEqual(["spectrometer"]);
    expect(result.protocol?.estimated_duration_s).toBe(7);
    expect(result.protocol?.source.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(validateCompiledProtocol(result.protocol)).toEqual([]);
  });

  it("fails closed on an unknown action", () => {
    const result = compileInvalid(protocol([step({ action: "calibrate" })]));
    expect(result.ok).toBe(false);
    expect(result.protocol).toBeNull();
    expect(result.errors[0]).toContain("UNKNOWN_ACTION");
  });

  it("fails closed on an unknown instrument", () => {
    const result = compileInvalid(protocol([step({ instrument: "missing" })]));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("UNKNOWN_INSTRUMENT");
  });

  it("rejects an ambiguous capability when instrument is omitted", () => {
    const second = capability({ instrument_id: "other-spectrometer" });
    const { instrument: _instrument, ...withoutInstrument } = step();
    const result = compileProtocol(protocol([withoutInstrument]), workcell([capability(), second]));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("AMBIGUOUS_CAPABILITY");
  });

  it("resolves an omitted instrument when exactly one capability matches", () => {
    const { instrument: _instrument, ...withoutInstrument } = step();
    const result = compileProtocol(protocol([withoutInstrument]), workcell());
    expect(result.ok).toBe(true);
    expect(result.protocol?.required_instruments).toEqual(["spectrometer"]);
  });

  it("reports invalid protocols instead of throwing", () => {
    expect(compileInvalid(null).errors[0]).toContain("INVALID_PROTOCOL");
    expect(compileInvalid({}).errors.length).toBeGreaterThan(0);
    expect(() => compileInvalid(null)).not.toThrow();
  });

  it("reports invalid workcells instead of throwing", () => {
    const result = compileProtocol(protocol(), { schema: "dirgha.lab.workcell/1" } as LabWorkcell);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("INVALID_WORKCELL");
  });

  it("validates each capability and rejects duplicate instrument ids", () => {
    const malformed = capability({ actions: [{ name: "measure", effect: "read", risk: "low", reversible: true, parameters: [] as unknown as Record<string, unknown> }] });
    expect(compileProtocol(protocol(), workcell([malformed])).errors.join(" ")).toContain("INVALID_CAPABILITY");
    expect(compileProtocol(protocol(), workcell([capability(), capability()])).errors.join(" ")).toContain("DUPLICATE_INSTRUMENT");
  });

  it("rejects physical low-risk capabilities", () => {
    const physical = capability({
      actions: [{ name: "move", effect: "physical", risk: "low", reversible: true }],
    });
    const result = compileProtocol(protocol([step({ action: "move" })]), workcell([physical]));
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("physical actions require moderate or higher risk");
  });

  it("copies safety metadata from the capability, not the protocol", () => {
    const physical = capability({
      actions: [{ name: "move", effect: "physical", risk: "high", reversible: false }],
    });
    const result = compileProtocol(protocol([step({ action: "move", hazard: "low" })]), workcell([physical]));
    expect(result.ok).toBe(true);
    expect(result.protocol?.actions[0]).toMatchObject({ effect: "physical", risk: "high", reversible: false });
  });

  it("enforces inclusive parameter min and max limits", () => {
    const instrument = capability({
      actions: [{ name: "measure", effect: "read", risk: "low", reversible: true, parameters: { exposure: { min: 2, max: 5 } } }],
    });
    for (const exposure of [2, 5]) {
      const result = compileProtocol(protocol([step({ parameters: { exposure } })]), workcell([instrument]));
      expect(result.ok).toBe(true);
    }
    for (const exposure of [1.99, 5.01]) {
      const result = compileProtocol(protocol([step({ parameters: { exposure } })]), workcell([instrument]));
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toContain("PARAMETER_OUT_OF_RANGE");
    }
  });

  it("rejects missing declared parameters", () => {
    const instrument = capability({
      actions: [{ name: "measure", effect: "read", risk: "low", reversible: true, parameters: { exposure: 1 } }],
    });
    const result = compileProtocol(protocol(), workcell([instrument]));
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain("MISSING_PARAMETER");
  });

  it("rejects non-numeric bounded parameters and malformed limits", () => {
    const action: LabCapabilityAction = { name: "measure", effect: "read", risk: "low", reversible: true, parameters: { exposure: { min: 0 } } };
    const nonNumeric = compileProtocol(protocol([step({ parameters: { exposure: "2" } })]), workcell([capability({ actions: [action] })]));
    expect(nonNumeric.errors[0]).toContain("INVALID_PARAMETER");
    const malformed = compileProtocol(protocol(), workcell([capability({ actions: [{ ...action, parameters: { exposure: { min: "zero" } } }] })]));
    expect(malformed.errors.join(" ")).toContain("INVALID_PARAMETER_LIMIT");
  });

  it("computes sorted unique instruments and total duration", () => {
    const second = capability({
      instrument_id: "balance",
      actions: [{ name: "weigh", effect: "read", risk: "low", reversible: true }],
    });
    const result = compileProtocol(protocol([
      step({ id: "second", action: "weigh", instrument: "balance", parameters: {}, max_duration_s: 4 }),
      step({ id: "first", max_duration_s: 3 }),
      step({ id: "repeat", max_duration_s: 2 }),
    ]), workcell([capability(), second]));
    expect(result.protocol?.required_instruments).toEqual(["balance", "spectrometer"]);
    expect(result.protocol?.estimated_duration_s).toBe(9);
  });

  it("returns default-duration warnings", () => {
    const result = compileProtocol(protocol(), workcell());
    expect(result.ok).toBe(true);
    expect(result.protocol?.estimated_duration_s).toBe(1);
    expect(result.protocol?.warnings).toEqual(result.warnings);
    expect(result.warnings[0]).toContain('step "read-1"');
    expect(result.warnings[0]).toContain("max_duration_s");
  });

  it("produces deterministic output independent of object key insertion order", () => {
    const first = protocol([step({ parameters: { z: 1, nested: { b: 2, a: 3 } }, max_duration_s: 2 })]);
    const second = protocol([step({ parameters: { nested: { a: 3, b: 2 }, z: 1 }, max_duration_s: 2 })]);
    const firstResult = compileProtocol(first, workcell());
    const secondResult = compileProtocol(second, workcell());
    expect(secondResult).toEqual(firstResult);
    expect(firstResult.protocol?.source.sha256).toBe(secondResult.protocol?.source.sha256);
    expect(firstResult.protocol?.actions[0].parameters).toEqual({ nested: { a: 3, b: 2 }, z: 1 });
  });

  it("rejects duplicate step ids through contract validation", () => {
    const result = compileInvalid(protocol([step(), step()]));
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("steps[1].id must be unique");
  });

  it("collects independent step errors and fails the entire compilation", () => {
    const result = compileInvalid(protocol([
      step({ id: "unknown", action: "missing" }),
      step({ id: "unknown-instrument", instrument: "missing" }),
      step({ id: "valid", max_duration_s: 2 }),
    ]));
    expect(result.ok).toBe(false);
    expect(result.protocol).toBeNull();
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("UNKNOWN_ACTION");
    expect(result.errors[1]).toContain("UNKNOWN_INSTRUMENT");
  });

  it("rejects cyclic and non-JSON protocol parameters without throwing", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => compileInvalid(protocol([step({ parameters: cyclic })]))).not.toThrow();
    expect(compileInvalid(protocol([step({ parameters: cyclic })])).errors[0]).toContain("INVALID_PROTOCOL_CONTENT");
    expect(compileInvalid(protocol([step({ parameters: { value: undefined } })])).ok).toBe(false);
  });
});

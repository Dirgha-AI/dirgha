import { describe, expect, it } from "vitest";
import { validateWorkcell } from "../../lab-contracts/src/index.js";
import { REFERENCE_PROTOCOL_ENTRIES, parseCapabilityRef } from "../src/index.js";
import { buildWorkcellFixture } from "./workcell-fixture.js";

const referenceCapabilities = [
  ...new Set(REFERENCE_PROTOCOL_ENTRIES.flatMap((entry) => entry.required_capabilities)),
].sort();

describe("buildWorkcellFixture", () => {
  it("builds a valid simulated workcell", () => {
    const workcell = buildWorkcellFixture(referenceCapabilities);
    expect(validateWorkcell(workcell)).toEqual([]);
    expect(workcell.provenance).toBe("simulated");
    expect(workcell.instruments.length).toBeGreaterThan(0);
  });

  it("groups capabilities by instrument and sorts them deterministically", () => {
    const entry = REFERENCE_PROTOCOL_ENTRIES[0];
    if (entry === undefined) throw new Error("reference catalog is empty");
    const workcell = buildWorkcellFixture(entry.required_capabilities);
    const instrumentIds = workcell.instruments.map((instrument) => instrument.instrument_id);
    expect(instrumentIds).toEqual([...instrumentIds].sort());
    for (const capability of entry.required_capabilities) {
      const parsed = parseCapabilityRef(capability);
      if (parsed === null) throw new Error(`malformed reference capability ${capability}`);
      const instrument = workcell.instruments.find(
        (candidate) => candidate.instrument_id === parsed.instrument_id,
      );
      expect(instrument?.actions.map((action) => action.name)).toContain(parsed.action);
    }
  });

  it("is deterministic", () => {
    expect(buildWorkcellFixture(referenceCapabilities)).toEqual(
      buildWorkcellFixture([...referenceCapabilities].reverse()),
    );
  });

  it("marks read actions low risk and reversible, and physical actions moderate", () => {
    const workcell = buildWorkcellFixture([
      "simulated-plate-reader:measure_tm",
      "simulated-liquid-handler:dispense",
    ]);
    const actions = workcell.instruments.flatMap((instrument) => instrument.actions);
    const read = actions.find((action) => action.name === "measure_tm");
    const physical = actions.find((action) => action.name === "dispense");
    expect(read).toMatchObject({ effect: "read", risk: "low", reversible: true });
    expect(physical).toMatchObject({ effect: "physical", risk: "moderate", reversible: false });
  });

  it.each(["simulated-thermocycler", ":heat", "heat:", "a:b:c", ""])(
    "rejects malformed capability %j",
    (capability) => {
      expect(() => buildWorkcellFixture([capability])).toThrow(/malformed capability/);
    },
  );
});

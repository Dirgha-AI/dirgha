import { describe, expect, it } from "vitest";
import type { LabProtocol } from "../../lab-contracts/src/index.js";
import {
  ASSAY_FAMILIES,
  REFERENCE_PROTOCOL_ENTRIES,
  compileProtocolEntry,
  type ProtocolCatalogEntry,
} from "../src/index.js";
import { buildWorkcellFixture } from "./workcell-fixture.js";

function entryForFamily(family: (typeof ASSAY_FAMILIES)[number]): ProtocolCatalogEntry {
  const entry = REFERENCE_PROTOCOL_ENTRIES.find((candidate) => candidate.family === family);
  if (entry === undefined) throw new Error(`no reference entry for ${family}`);
  return entry;
}

function multiCapabilityEntry(): ProtocolCatalogEntry {
  const entry = REFERENCE_PROTOCOL_ENTRIES.find(
    (candidate) => candidate.required_capabilities.length >= 3,
  );
  if (entry === undefined) throw new Error("no multi-capability reference entry");
  return entry;
}

describe("compileProtocolEntry", () => {
  it.each(ASSAY_FAMILIES)("compiles a %s entry against a matching fixture", (family) => {
    const entry = entryForFamily(family);
    const result = compileProtocolEntry(entry, buildWorkcellFixture(entry.required_capabilities));
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.protocol).not.toBeNull();
  });

  it("compiles every reference entry against its own fixture", () => {
    expect(REFERENCE_PROTOCOL_ENTRIES).toHaveLength(60);
    for (const entry of REFERENCE_PROTOCOL_ENTRIES) {
      const result = compileProtocolEntry(entry, buildWorkcellFixture(entry.required_capabilities));
      expect({ catalog_id: entry.catalog_id, ok: result.ok, errors: result.errors }).toEqual({
        catalog_id: entry.catalog_id,
        ok: true,
        errors: [],
      });
    }
  });

  it("preserves protocol identity and step count in the compiled result", () => {
    const entry = entryForFamily("amplification");
    const result = compileProtocolEntry(entry, buildWorkcellFixture(entry.required_capabilities));
    expect(result.protocol?.source).toMatchObject({
      protocol_id: entry.protocol.protocol_id,
      version: entry.protocol.version,
    });
    expect(result.protocol?.source.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.protocol?.actions).toHaveLength(entry.protocol.steps.length);
  });

  it("is deterministic", () => {
    const entry = entryForFamily("thermostability");
    const workcell = buildWorkcellFixture(entry.required_capabilities);
    expect(compileProtocolEntry(entry, workcell)).toEqual(compileProtocolEntry(entry, workcell));
  });

  it("fails when a required capability is missing", () => {
    const entry = multiCapabilityEntry();
    const omitted = entry.required_capabilities[0];
    if (omitted === undefined) throw new Error("entry has no capabilities");
    const reduced = buildWorkcellFixture(
      entry.required_capabilities.filter((capability) => capability !== omitted),
    );
    const result = compileProtocolEntry(entry, reduced);
    expect(result.ok).toBe(false);
    expect(result.protocol).toBeNull();
    expect(result.errors.some((error) => error.startsWith("MISSING_CAPABILITY"))).toBe(true);
    expect(result.errors.join(" ")).toContain(omitted);
  });

  it("fails when the workcell lacks the protocol's instruments", () => {
    const entry = entryForFamily("absorbance");
    const foreign = entryForFamily("crystallization");
    const result = compileProtocolEntry(entry, buildWorkcellFixture(foreign.required_capabilities));
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("UNKNOWN_INSTRUMENT");
  });

  it("fails closed on an invalid workcell", () => {
    const entry = entryForFamily("fluorescence");
    const workcell = buildWorkcellFixture(entry.required_capabilities);
    const result = compileProtocolEntry(entry, { ...workcell, instruments: [] });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("INVALID_WORKCELL");
  });

  it("fails closed on a malformed protocol without throwing", () => {
    const entry = entryForFamily("fluorescence");
    const malformed = { ...entry, protocol: null } as unknown as ProtocolCatalogEntry;
    let result: ReturnType<typeof compileProtocolEntry> | undefined;
    expect(() => {
      result = compileProtocolEntry(malformed, buildWorkcellFixture(entry.required_capabilities));
    }).not.toThrow();
    expect(result?.ok).toBe(false);
    expect(result?.errors.join(" ")).toContain("INVALID_PROTOCOL");
  });

  it("reports a malformed capability reference", () => {
    const entry = entryForFamily("fluorescence");
    const malformed = {
      ...entry,
      required_capabilities: ["simulated-plate-reader"],
    } as ProtocolCatalogEntry;
    const result = compileProtocolEntry(malformed, buildWorkcellFixture(entry.required_capabilities));
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("INVALID_CAPABILITY");
  });
});

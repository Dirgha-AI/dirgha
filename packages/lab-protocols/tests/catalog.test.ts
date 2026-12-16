import { describe, expect, it } from "vitest";
import { validateProtocol } from "../../lab-contracts/src/index.js";
import {
  ASSAY_FAMILIES,
  PROTOCOL_CATALOG_SCHEMA,
  ProtocolCatalogError,
  REFERENCE_PROTOCOL_CATALOG,
  REFERENCE_PROTOCOL_ENTRIES,
  compareVersions,
  createProtocolCatalog,
  getProtocol,
  listProtocols,
  parseCapabilityRef,
  type ProtocolCatalogEntry,
} from "../src/index.js";

function entryAt(index: number): ProtocolCatalogEntry {
  const value = REFERENCE_PROTOCOL_ENTRIES[index];
  if (value === undefined) throw new Error(`reference catalog has no entry ${index}`);
  return value;
}

function stepCapabilities(entry: ProtocolCatalogEntry): string[] {
  return [
    ...new Set(
      entry.protocol.steps.map((step) => {
        if (step.instrument === undefined) throw new Error(`step ${step.id} has no instrument`);
        return `${step.instrument}:${step.action}`;
      }),
    ),
  ].sort();
}

describe("reference protocol catalog", () => {
  it("is a versioned catalog with the expected schema", () => {
    expect(REFERENCE_PROTOCOL_CATALOG.schema).toBe(PROTOCOL_CATALOG_SCHEMA);
    expect(REFERENCE_PROTOCOL_CATALOG.catalog_id).toBe("dirgha-reference-protocols");
    expect(REFERENCE_PROTOCOL_CATALOG.version).toBe("1.0.0");
    expect(REFERENCE_PROTOCOL_CATALOG.entries).toEqual(REFERENCE_PROTOCOL_ENTRIES);
  });

  it("contains exactly 60 protocols, 12 in each of the five assay families", () => {
    expect(REFERENCE_PROTOCOL_ENTRIES).toHaveLength(60);
    expect(REFERENCE_PROTOCOL_CATALOG.entries).toHaveLength(60);
    for (const family of ASSAY_FAMILIES) {
      expect(
        REFERENCE_PROTOCOL_ENTRIES.filter((entry) => entry.family === family),
        family,
      ).toHaveLength(12);
    }
  });

  it("has a unique protocol_id + version for every entry", () => {
    const identities = REFERENCE_PROTOCOL_ENTRIES.map(
      (entry) => `${entry.protocol.protocol_id}@${entry.protocol.version}`,
    );
    expect(identities).toHaveLength(60);
    expect(new Set(identities).size).toBe(identities.length);
  });

  it("has a unique catalog_id for every entry", () => {
    const ids = REFERENCE_PROTOCOL_ENTRIES.map((entry) => entry.catalog_id);
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("passes validateProtocol for every entry", () => {
    for (const entry of REFERENCE_PROTOCOL_ENTRIES) {
      expect(validateProtocol(entry.protocol)).toEqual([]);
    }
  });

  it("formats every required capability as instrument_id:action", () => {
    for (const entry of REFERENCE_PROTOCOL_ENTRIES) {
      expect(entry.required_capabilities.length).toBeGreaterThan(0);
      for (const capability of entry.required_capabilities) {
        expect(parseCapabilityRef(capability)).not.toBeNull();
      }
    }
  });

  it("keeps required capabilities exactly equal to the capabilities used by steps", () => {
    for (const entry of REFERENCE_PROTOCOL_ENTRIES) {
      expect([...entry.required_capabilities].sort()).toEqual(stepCapabilities(entry));
    }
  });
});

describe("createProtocolCatalog", () => {
  it("accepts the reference entries and applies default identity", () => {
    const catalog = createProtocolCatalog(REFERENCE_PROTOCOL_ENTRIES);
    expect(catalog.schema).toBe(PROTOCOL_CATALOG_SCHEMA);
    expect(catalog.catalog_id).toBe("dirgha-reference-protocols");
    expect(catalog.version).toBe("1.0.0");
    expect(catalog.entries).toHaveLength(REFERENCE_PROTOCOL_ENTRIES.length);
  });

  it("accepts explicit catalog identity", () => {
    const catalog = createProtocolCatalog(REFERENCE_PROTOCOL_ENTRIES, {
      catalog_id: "custom",
      version: "2.0.0",
    });
    expect(catalog).toMatchObject({ catalog_id: "custom", version: "2.0.0" });
  });

  it("rejects non-array entries with a typed invalid-manifest error", () => {
    try {
      createProtocolCatalog(null as unknown as readonly ProtocolCatalogEntry[]);
      expect.unreachable("expected catalog creation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolCatalogError);
      expect(error).toMatchObject({ code: "INVALID_MANIFEST" });
    }
  });

  it("rejects malformed entries and reports indexed diagnostics", () => {
    const base = entryAt(0);
    const malformed = [
      null,
      { ...base, catalog_id: "" },
      { ...base, family: "mass-spectrometry" },
      { ...base, summary: "  " },
      { ...base, required_capabilities: [] },
      { ...base, required_capabilities: ["simulated-thermocycler"] },
      { ...base, required_capabilities: ["simulated-thermocycler:heat", "simulated-thermocycler:heat"] },
      { ...base, protocol: { ...base.protocol, steps: [] } },
    ] as unknown as readonly ProtocolCatalogEntry[];
    try {
      createProtocolCatalog(malformed);
      expect.unreachable("expected catalog creation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolCatalogError);
      const catalogError = error as ProtocolCatalogError;
      expect(catalogError.code).toBe("INVALID_MANIFEST");
      const details = catalogError.errors.join(" ");
      expect(details).toContain("entries[0] must be an object");
      expect(details).toContain("entries[1].catalog_id must be a non-empty string");
      expect(details).toContain("entries[2].family must be one of");
      expect(details).toContain("entries[3].summary must be a non-empty string");
      expect(details).toContain("entries[4].required_capabilities must be a non-empty array");
      expect(details).toContain("entries[5].required_capabilities[0] must be instrument_id:action");
      expect(details).toContain("entries[6].required_capabilities[1] duplicates");
      expect(details).toContain("entries[7].protocol: steps must be a non-empty array");
    }
  });

  it("rejects duplicate protocol identities", () => {
    const first = entryAt(0);
    expect(() =>
      createProtocolCatalog([first, { ...entryAt(1), protocol: first.protocol }]),
    ).toThrow(ProtocolCatalogError);
    try {
      createProtocolCatalog([first, { ...entryAt(1), protocol: first.protocol }]);
    } catch (error) {
      expect(error).toMatchObject({ code: "DUPLICATE_PROTOCOL" });
      expect((error as ProtocolCatalogError).errors.join(" ")).toContain(
        `${first.protocol.protocol_id}@${first.protocol.version}`,
      );
    }
  });

  it("rejects duplicate catalog ids", () => {
    try {
      createProtocolCatalog([entryAt(0), { ...entryAt(1), catalog_id: entryAt(0).catalog_id }]);
      expect.unreachable("expected catalog creation to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "DUPLICATE_PROTOCOL" });
      expect((error as ProtocolCatalogError).errors.join(" ")).toContain("catalog_id");
    }
  });

  it("allows the same protocol id at different versions", () => {
    const versions = REFERENCE_PROTOCOL_ENTRIES.filter(
      (entry) => entry.protocol.protocol_id === "thermo-dsf-reference",
    );
    expect(versions).toHaveLength(2);
    expect(() => createProtocolCatalog(versions)).not.toThrow();
  });
});

describe("listProtocols", () => {
  it("returns a deterministic summary per entry", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG);
    expect(summaries).toHaveLength(REFERENCE_PROTOCOL_ENTRIES.length);
    expect(listProtocols(REFERENCE_PROTOCOL_CATALOG)).toEqual(summaries);
    for (const summary of summaries) {
      expect(summary.required_capabilities.length).toBeGreaterThan(0);
      expect(summary.summary.length).toBeGreaterThan(0);
    }
  });

  it("is independent of entry insertion order", () => {
    const reversed = createProtocolCatalog([...REFERENCE_PROTOCOL_ENTRIES].reverse());
    expect(listProtocols(reversed)).toEqual(listProtocols(REFERENCE_PROTOCOL_CATALOG));
  });

  it("orders by family, then protocol id, then version", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG);
    expect(summaries.length).toBeGreaterThan(1);
    for (let index = 1; index < summaries.length; index += 1) {
      const previous = summaries[index - 1];
      const current = summaries[index];
      if (previous === undefined || current === undefined) throw new Error("unreachable");
      let order: number;
      if (previous.family !== current.family) {
        order = previous.family < current.family ? -1 : 1;
      } else if (previous.protocol_id !== current.protocol_id) {
        order = previous.protocol_id < current.protocol_id ? -1 : 1;
      } else {
        order = compareVersions(previous.version, current.version);
      }
      expect(order).toBeLessThanOrEqual(0);
    }
  });

  it("compares dotted versions numerically", () => {
    expect(compareVersions("1.9.0", "1.10.0")).toBeLessThan(0);
    expect(compareVersions("1.0.1", "1.0.0")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
    expect(compareVersions("1.0", "1.0.0")).toBeLessThan(0);
  });

  it("returns one summary per entry in a deterministic order", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG);
    expect(summaries).toHaveLength(60);
    expect(new Set(summaries.map((summary) => summary.catalog_id)).size).toBe(60);
    expect(listProtocols(REFERENCE_PROTOCOL_CATALOG)).toEqual(summaries);
    const reversed = createProtocolCatalog([...REFERENCE_PROTOCOL_ENTRIES].reverse());
    expect(listProtocols(reversed)).toEqual(summaries);
  });

  it("filters by family", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG, { family: "crystallization" });
    expect(summaries).toHaveLength(12);
    expect(summaries.every((summary) => summary.family === "crystallization")).toBe(true);
  });

  it("filters by exact capability", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG, {
      capability: "simulated-thermocycler:amplify",
    });
    const expected = REFERENCE_PROTOCOL_ENTRIES.filter((entry) =>
      entry.required_capabilities.includes("simulated-thermocycler:amplify"),
    );
    expect(summaries).toHaveLength(expected.length);
    expect(
      summaries.every((summary) =>
        summary.required_capabilities.includes("simulated-thermocycler:amplify"),
      ),
    ).toBe(true);
  });

  it("combines family and capability filters", () => {
    const summaries = listProtocols(REFERENCE_PROTOCOL_CATALOG, {
      family: "amplification",
      capability: "simulated-thermocycler:amplify",
    });
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    expect(
      summaries.every(
        (summary) =>
          summary.family === "amplification" &&
          summary.required_capabilities.includes("simulated-thermocycler:amplify"),
      ),
    ).toBe(true);
  });

  it("returns an empty list when nothing matches", () => {
    expect(
      listProtocols(REFERENCE_PROTOCOL_CATALOG, { capability: "simulated-thermocycler:none" }),
    ).toEqual([]);
  });
});

describe("getProtocol", () => {
  it("returns an exact version", () => {
    const entry = getProtocol(REFERENCE_PROTOCOL_CATALOG, "thermo-dsf-reference", "1.0.0");
    expect(entry.protocol.version).toBe("1.0.0");
    expect(entry.catalog_id).toBe("thermo-dsf-reference-v1");
  });

  it("returns the highest version when version is omitted", () => {
    const entry = getProtocol(REFERENCE_PROTOCOL_CATALOG, "thermo-dsf-reference");
    expect(entry.protocol.version).toBe("1.1.0");
  });

  it("throws a typed error for an unknown protocol", () => {
    try {
      getProtocol(REFERENCE_PROTOCOL_CATALOG, "does-not-exist");
      expect.unreachable("expected lookup to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolCatalogError);
      expect(error).toMatchObject({
        code: "UNKNOWN_PROTOCOL",
        protocolId: "does-not-exist",
        catalogId: REFERENCE_PROTOCOL_CATALOG.catalog_id,
      });
    }
  });

  it("throws a typed error for an unknown version", () => {
    try {
      getProtocol(REFERENCE_PROTOCOL_CATALOG, "thermo-dsf-reference", "9.9.9");
      expect.unreachable("expected lookup to fail");
    } catch (error) {
      expect(error).toMatchObject({
        code: "UNKNOWN_PROTOCOL",
        protocolId: "thermo-dsf-reference",
        version: "9.9.9",
      });
    }
  });
});

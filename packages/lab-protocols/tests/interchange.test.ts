import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LabProtocol } from "../../lab-contracts/src/index.js";
import {
  ANIML_MINIMAL_ADAPTER,
  ASM_MINIMAL_ADAPTER,
  ASSAY_FAMILIES,
  REFERENCE_PROTOCOL_CATALOG,
  REFERENCE_PROTOCOL_ENTRIES,
  exportAnimlMinimal,
  exportAsmMinimal,
  importAnimlMinimal,
  importAsmMinimal,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");

function fixtureProtocol(): LabProtocol {
  return {
    schema: "dirgha.lab.protocol/1",
    protocol_id: "interchange-minimal-v1",
    version: "1.0.0",
    name: "Minimal interchange fixture",
    steps: [
      {
        id: "dispense",
        action: "dispense",
        instrument: "simulated-liquid-handler",
        parameters: { sample_id: "sample-a", volume_ul: 20 },
        preconditions: ["liquid handler is healthy"],
        postconditions: ["sample-a dispensed"],
        max_duration_s: 60,
        hazard: "moderate",
      },
      {
        id: "measure",
        action: "measure",
        instrument: "simulated-plate-reader",
        parameters: { sample_id: "sample-a", replicate: 3, nested: { b: 2, a: 1 } },
        preconditions: ["dispense succeeded"],
        max_duration_s: 30,
        hazard: "low",
      },
    ],
    parameters: { sample_id: "sample-a", replicates: 3 },
    hazards: ["low", "moderate"],
    stop_conditions: ["operator_stop", "instrument_fault"],
    metadata: { safety_boundary: "simulation-only", fixture: true },
  };
}

describe("reference catalog count", () => {
  it("keeps exactly 60 reference protocols, 12 per assay family", () => {
    expect(REFERENCE_PROTOCOL_CATALOG.entries).toHaveLength(60);
    expect(REFERENCE_PROTOCOL_ENTRIES).toHaveLength(60);
    for (const family of ASSAY_FAMILIES) {
      expect(REFERENCE_PROTOCOL_ENTRIES.filter((entry) => entry.family === family)).toHaveLength(12);
    }
  });
});

describe("minimal AnIML-style XML adapter", () => {
  it("round-trips the committed clean-room fixture", () => {
    const xml = readFileSync(join(fixtures, "animl-minimal.xml"), "utf8");
    const imported = importAnimlMinimal(xml);
    expect(imported.errors).toEqual([]);
    expect(imported.ok).toBe(true);
    expect(imported.protocol).toEqual(fixtureProtocol());

    const exported = exportAnimlMinimal(fixtureProtocol());
    expect(exported.ok).toBe(true);
    expect(exported.data).toBe(xml);

    const viaAdapter = ANIML_MINIMAL_ADAPTER.exportProtocol(fixtureProtocol());
    expect(viaAdapter.ok).toBe(true);
    expect(ANIML_MINIMAL_ADAPTER.importProtocol(viaAdapter.data ?? "").protocol).toEqual(fixtureProtocol());
  });

  it("fails closed on malformed XML, unsupported versions, and invalid protocols", () => {
    expect(importAnimlMinimal("<animl-minimal version=\"1\"><protocol>").errors.join(" ")).toContain("MALFORMED_XML");
    expect(importAnimlMinimal("<animl-minimal version=\"2\"/>").errors.join(" ")).toContain("UNSUPPORTED_FORMAT_VERSION");
    expect(importAnimlMinimal("<other/>").errors.join(" ")).toContain("INVALID_STRUCTURE");
    const missing = "<animl-minimal version=\"1\"><protocol id=\"x\" version=\"1\"><name>X</name></protocol></animl-minimal>";
    expect(importAnimlMinimal(missing).errors.join(" ")).toContain("INVALID_STRUCTURE");
  });
});

describe("minimal ASM-style JSON adapter", () => {
  it("round-trips the committed clean-room fixture", () => {
    const json = readFileSync(join(fixtures, "asm-minimal.json"), "utf8");
    const imported = importAsmMinimal(json);
    expect(imported.errors).toEqual([]);
    expect(imported.ok).toBe(true);
    expect(imported.protocol).toEqual(fixtureProtocol());

    const exported = exportAsmMinimal(fixtureProtocol());
    expect(exported.ok).toBe(true);
    expect(exported.data).toBe(json);

    const viaAdapter = ASM_MINIMAL_ADAPTER.exportProtocol(fixtureProtocol());
    expect(viaAdapter.ok).toBe(true);
    expect(ASM_MINIMAL_ADAPTER.importProtocol(viaAdapter.data ?? "").protocol).toEqual(fixtureProtocol());
  });

  it("fails closed on malformed JSON, unsupported versions, and invalid protocols", () => {
    expect(importAsmMinimal("{ nope").errors.join(" ")).toContain("MALFORMED_JSON");
    expect(importAsmMinimal(JSON.stringify({ asm_minimal: "2", protocol: {} })).errors.join(" ")).toContain("UNSUPPORTED_FORMAT_VERSION");
    expect(importAsmMinimal(JSON.stringify({ asm_minimal: "1", protocol: { id: "x" } })).errors.join(" ")).toContain("INVALID_STRUCTURE");
    expect(importAsmMinimal(JSON.stringify({ asm_minimal: "1", protocol: { id: "x", version: "1", name: "X", parameters: {}, hazards: [], stop_conditions: [], steps: [] } })).errors.join(" ")).toContain("INVALID_PROTOCOL");
  });
});

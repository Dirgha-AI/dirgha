/** Offline tests for the standards-shaped fixture adapters. No network, no hardware. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateProtocol } from "../../lab-contracts/src/index.js";
import {
  STANDARDS_IMPORT_SCHEMA,
  importLadsFixture,
  importOpcUaFixture,
  importSila2Fixture,
  type StandardsImportResult,
} from "../src/standards/index.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/standards/${name}`, import.meta.url)), "utf8")) as unknown;

const cases: ReadonlyArray<{ name: string; invalid: string; run: (input: unknown) => StandardsImportResult; format: string }> = [
  { name: "sila2-thermomixer.json", invalid: "sila2-invalid.json", run: importSila2Fixture, format: "sila2-shaped" },
  { name: "opcua-plate-reader.json", invalid: "opcua-invalid.json", run: importOpcUaFixture, format: "opc-ua-shaped" },
  { name: "lads-absorbance.json", invalid: "lads-invalid.json", run: importLadsFixture, format: "lads-shaped" },
];

describe("standards-shaped import adapters", () => {
  for (const testCase of cases) {
    it(`maps ${testCase.name} into a valid canonical protocol without claiming conformance`, () => {
      const result = testCase.run(fixture(testCase.name));
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.protocol).not.toBeNull();
      expect(validateProtocol(result.protocol)).toEqual([]);
      expect(result.protocol?.schema).toBe("dirgha.lab.protocol/1");
      expect(result.source.format).toBe(testCase.format);
      expect(result.source.conformance).toBe("not-claimed");
      expect(result.source.notes.join(" ")).toMatch(/No conformance/);
      const metadata = result.protocol?.metadata as { import?: { schema?: string; conformance?: string } };
      expect(metadata.import?.schema).toBe(STANDARDS_IMPORT_SCHEMA);
      expect(metadata.import?.conformance).toBe("not-claimed");
      const ids = result.protocol?.steps.map((step) => step.id) ?? [];
      expect(new Set(ids).size).toBe(ids.length);
    });

    it(`is deterministic for ${testCase.name}`, () => {
      expect(testCase.run(fixture(testCase.name))).toEqual(testCase.run(fixture(testCase.name)));
    });

    it(`fails closed for ${testCase.invalid}`, () => {
      const result = testCase.run(fixture(testCase.invalid));
      expect(result.ok).toBe(false);
      expect(result.protocol).toBeNull();
      expect(result.errors.length).toBeGreaterThan(0);
    });
  }

  it("rejects non-object input in every adapter", () => {
    for (const run of [importSila2Fixture, importOpcUaFixture, importLadsFixture]) {
      const result = run("not-an-object");
      expect(result.ok).toBe(false);
      expect(result.protocol).toBeNull();
    }
  });
});

/** Offline validation tests for the versioned artifact contracts. */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LAB_ARTIFACT_INDEX_SCHEMA,
  LAB_ARTIFACT_SCHEMA,
  artifactSchemaVersion,
  validateArtifact,
  validateArtifactIndex,
  type LabArtifact,
} from "../src/index.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8")) as unknown;

const validArtifact = (): LabArtifact => fixture("artifact.valid.json") as LabArtifact;

describe("artifact contracts", () => {
  it("accepts the valid fixture", () => {
    expect(validateArtifact(validArtifact())).toEqual([]);
    expect(artifactSchemaVersion(validArtifact())).toBe(LAB_ARTIFACT_SCHEMA);
  });

  it("rejects the invalid fixture with one error per broken field", () => {
    const errors = validateArtifact(fixture("artifact.invalid.json"));
    expect(errors.length).toBeGreaterThanOrEqual(6);
    expect(errors.join("\n")).toMatch(/schema must be dirgha\.lab\.artifact\/1/);
    expect(errors.join("\n")).toMatch(/artifact_id must be lowercase sha256 hex/);
    expect(errors.join("\n")).toMatch(/bytes must be a non-negative integer/);
    expect(errors.join("\n")).toMatch(/created_at must be an ISO timestamp/);
  });

  it("rejects a mismatched artifact_id and sha256", () => {
    const artifact = { ...validArtifact(), artifact_id: "b".repeat(64) };
    expect(validateArtifact(artifact)).toContain("artifact_id must equal sha256");
  });

  it("rejects non-objects and missing metadata shape", () => {
    expect(validateArtifact(null)).toEqual(["artifact must be an object"]);
    expect(validateArtifact({ ...validArtifact(), metadata: [] })).toContain("metadata must be an object");
  });

  it("validates a sorted unique index and rejects unsorted or duplicate entries", () => {
    const first = validArtifact();
    const second: LabArtifact = { ...first, artifact_id: "a".repeat(64), sha256: "a".repeat(64) };
    expect(validateArtifactIndex({ schema: LAB_ARTIFACT_INDEX_SCHEMA, artifacts: [first, second] })).toEqual([]);
    expect(validateArtifactIndex({ schema: LAB_ARTIFACT_INDEX_SCHEMA, artifacts: [second, first] }).join("\n")).toMatch(/sorted/);
    expect(validateArtifactIndex({ schema: LAB_ARTIFACT_INDEX_SCHEMA, artifacts: [first, first] }).join("\n")).toMatch(/unique/);
    expect(validateArtifactIndex({ artifacts: [] })[0]).toBe(`schema must be ${LAB_ARTIFACT_INDEX_SCHEMA}`);
  });

  it("keeps the JSON schemas aligned with the validators", () => {
    const schema = JSON.parse(
      readFileSync(fileURLToPath(new URL("../schemas/artifact.v1.schema.json", import.meta.url)), "utf8"),
    ) as { required: string[]; properties: { schema: { const: string } } };
    expect(schema.properties.schema.const).toBe(LAB_ARTIFACT_SCHEMA);
    expect(schema.required).toEqual(["schema", "artifact_id", "kind", "media_type", "sha256", "bytes", "created_at", "producer"]);
  });
});

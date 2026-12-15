import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { LabProtocol, LabWorkcell } from "../../lab-contracts/src/index.js";
import {
  PROTOCOL_PACK_SCHEMA,
  PROTOCOL_PACK_REVIEW_SCHEMA,
  PROTOCOL_PACK_SUBMISSION_SCHEMA,
  ProtocolPackLoadError,
  createProtocolPackSubmission,
  loadProtocolPack,
  reviewProtocolPack,
  validateProtocolPackManifest,
  validateProtocolPackReview,
  validateProtocolPackSubmission,
  type ProtocolPackManifest,
} from "../src/index.js";

function protocol(overrides: Record<string, unknown> = {}): LabProtocol {
  return {
    schema: "dirgha.lab.protocol/1",
    protocol_id: "thermostability-reference-v1",
    version: "1.0.0",
    name: "Reference thermostability protocol",
    steps: [{
      id: "measure",
      action: "measure",
      instrument: "reader",
      parameters: { sample_id: "sample-a", tm_c: 62.4 },
      max_duration_s: 1,
      hazard: "low",
    }],
    parameters: { measurement_unit: "C" },
    hazards: ["low"],
    stop_conditions: ["operator_stop", "instrument_fault"],
    ...overrides,
  } as LabProtocol;
}

function manifest(overrides: Record<string, unknown> = {}): ProtocolPackManifest {
  return {
    schema: PROTOCOL_PACK_SCHEMA,
    pack_id: "reference-thermostability",
    version: "1.0.0",
    name: "Reference thermostability pack",
    description: "Offline reference protocol pack.",
    license: "Apache-2.0",
    authors: ["Dirgha Lab"],
    protocols: [protocol()],
    metadata: { safety_boundary: "simulation-only" },
    ...overrides,
  } as ProtocolPackManifest;
}

function workcell(action = "measure"): LabWorkcell {
  return {
    schema: "dirgha.lab.workcell/1",
    workcell_id: "reference-cell",
    provenance: "simulated",
    instruments: [{
      schema: "dirgha.lab-capability/1",
      instrument_id: "reader",
      kind: "simulated-plate-reader",
      actions: [{ name: action, effect: "read", risk: "low", reversible: true, parameters: { sample_id: { type: "string" }, tm_c: { type: "number" } } }],
      limits: {},
      health: "healthy",
      provenance: "simulated",
    }],
  };
}

const tempDirs: string[] = [];
function tempFile(name: string, contents?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-lab-packs-"));
  tempDirs.push(dir);
  const path = join(dir, name);
  if (contents !== undefined) writeFileSync(path, contents, "utf8");
  return path;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("protocol pack manifest validation", () => {
  it("accepts a valid pack", () => {
    expect(validateProtocolPackManifest(manifest())).toEqual([]);
  });

  it("rejects non-objects and unknown schemas", () => {
    expect(validateProtocolPackManifest(null)).toEqual(["manifest must be an object"]);
    expect(validateProtocolPackManifest(manifest({ schema: "dirgha.lab.protocol-pack/2" }))).toContain(`schema must be ${PROTOCOL_PACK_SCHEMA}`);
  });

  it.each(["pack_id", "version", "name", "description", "license"])("requires a non-empty %s", (field) => {
    expect(validateProtocolPackManifest(manifest({ [field]: "  " }))).toContain(`${field} must be a non-empty string`);
  });

  it("requires a non-empty authors string array", () => {
    expect(validateProtocolPackManifest(manifest({ authors: [] }))).toContain("authors must be a non-empty array of non-empty strings");
    expect(validateProtocolPackManifest(manifest({ authors: ["valid", ""] }))).toContain("authors must be a non-empty array of non-empty strings");
  });

  it("requires a non-empty protocols array", () => {
    expect(validateProtocolPackManifest(manifest({ protocols: [] }))).toContain("protocols must be a non-empty array");
  });

  it("rejects duplicate protocol id and version pairs", () => {
    const errors = validateProtocolPackManifest(manifest({ protocols: [protocol(), protocol()] }));
    expect(errors).toContain("protocols[1]: duplicate protocol_id + version thermostability-reference-v1@1.0.0");
  });

  it("allows the same protocol id at different versions", () => {
    expect(validateProtocolPackManifest(manifest({ protocols: [protocol(), protocol({ version: "2.0.0" })] }))).toEqual([]);
  });

  it("delegates invalid protocol diagnostics with an indexed path", () => {
    expect(validateProtocolPackManifest(manifest({ protocols: [protocol({ steps: [] })] }))).toContain("protocols[0]: steps must be a non-empty array");
  });

  it("requires metadata to be an object when present", () => {
    expect(validateProtocolPackManifest(manifest({ metadata: [] }))).toContain("metadata must be an object");
  });
});

describe("protocol pack review", () => {
  it("returns a deterministic passing review with stable ids", () => {
    const first = reviewProtocolPack(manifest());
    expect(first.schema).toBe(PROTOCOL_PACK_REVIEW_SCHEMA);
    expect(first.passed).toBe(true);
    expect(first.summary).toEqual({ total: 3, passed: 2, failed: 0, skipped: 1 });
    expect(first.checks.map((check) => check.id)).toEqual(["manifest.structure", "protocol.0.contract", "workcells.compile"]);
    expect(reviewProtocolPack(manifest())).toEqual(first);
    expect(validateProtocolPackReview(first)).toEqual([]);
  });

  it("rejects a malformed schema without throwing", () => {
    const report = reviewProtocolPack(manifest({ schema: "unknown" }));
    expect(report.passed).toBe(false);
    expect(report.checks[0]).toMatchObject({ id: "manifest.structure", status: "failed" });
  });

  it("rejects duplicate protocol identities", () => {
    const report = reviewProtocolPack(manifest({ protocols: [protocol(), protocol()] }));
    expect(report.passed).toBe(false);
    expect(report.checks[0]?.details.join(" ")).toContain("duplicate protocol_id + version");
  });

  it("rejects invalid embedded protocols", () => {
    const report = reviewProtocolPack(manifest({ protocols: [protocol({ stop_conditions: [] })] }));
    expect(report.passed).toBe(false);
    expect(report.checks.find((check) => check.id === "protocol.0.contract")?.status).toBe("failed");
  });

  it("hashes canonical JSON independently of object key order", () => {
    const a = manifest();
    const b = { metadata: a.metadata, protocols: a.protocols, authors: a.authors, license: a.license, description: a.description, name: a.name, version: a.version, pack_id: a.pack_id, schema: a.schema };
    expect(reviewProtocolPack(a).manifest_sha256).toBe(reviewProtocolPack(b).manifest_sha256);
  });

  it("matches an independently computed canonical SHA-256", () => {
    const canonical = '{"authors":["Dirgha Lab"],"description":"Offline reference protocol pack.","license":"Apache-2.0","metadata":{"safety_boundary":"simulation-only"},"name":"Reference thermostability pack","pack_id":"reference-thermostability","protocols":[{"hazards":["low"],"name":"Reference thermostability protocol","parameters":{"measurement_unit":"C"},"protocol_id":"thermostability-reference-v1","schema":"dirgha.lab.protocol/1","steps":[{"action":"measure","hazard":"low","id":"measure","instrument":"reader","max_duration_s":1,"parameters":{"sample_id":"sample-a","tm_c":62.4}}],"stop_conditions":["operator_stop","instrument_fault"],"version":"1.0.0"}],"schema":"dirgha.lab.protocol-pack/1","version":"1.0.0"}';
    expect(reviewProtocolPack(manifest()).manifest_sha256).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  it("changes the hash when array order changes", () => {
    const second = protocol({ protocol_id: "another", version: "1.0.0" });
    expect(reviewProtocolPack(manifest({ protocols: [protocol(), second] })).manifest_sha256).not.toBe(reviewProtocolPack(manifest({ protocols: [second, protocol()] })).manifest_sha256);
  });

  it("compiles every protocol against every supplied workcell", () => {
    const second = protocol({ protocol_id: "second", version: "1.0.0" });
    const report = reviewProtocolPack(manifest({ protocols: [protocol(), second] }), { workcells: [workcell(), workcell()] });
    expect(report.passed).toBe(true);
    expect(report.checks.filter((check) => check.id.startsWith("compile."))).toHaveLength(4);
    expect(validateProtocolPackReview(report)).toEqual([]);
  });

  it("fails when a protocol does not compile against a workcell", () => {
    const report = reviewProtocolPack(manifest(), { workcells: [workcell("unknown-action")] });
    expect(report.passed).toBe(false);
    expect(report.checks.find((check) => check.id === "compile.0.0")).toMatchObject({ status: "failed" });
    expect(report.checks.find((check) => check.id === "compile.0.0")?.details.join(" ")).toContain("UNKNOWN_ACTION");
  });

  it("reports empty workcell input as skipped", () => {
    const report = reviewProtocolPack(manifest(), { workcells: [] });
    expect(report.checks.find((check) => check.id === "workcells.compile")?.status).toBe("skipped");
  });
});

describe("local submission bundles", () => {
  it("creates a deterministic ready-for-review bundle", () => {
    const first = createProtocolPackSubmission(manifest(), { workcells: [workcell()] });
    expect(first.schema).toBe(PROTOCOL_PACK_SUBMISSION_SCHEMA);
    expect(first.status).toBe("ready-for-review");
    expect(first.manifest_sha256).toBe(first.review.manifest_sha256);
    expect(createProtocolPackSubmission(manifest(), { workcells: [workcell()] })).toEqual(first);
    expect(validateProtocolPackSubmission(first)).toEqual([]);
  });

  it("creates a rejected bundle for an invalid manifest", () => {
    const bundle = createProtocolPackSubmission(manifest({ license: "" }));
    expect(bundle.status).toBe("rejected");
    expect(bundle.review.passed).toBe(false);
    expect(validateProtocolPackSubmission(bundle)).toEqual([]);
  });

  it("creates a rejected bundle when compilation fails", () => {
    const bundle = createProtocolPackSubmission(manifest(), { workcells: [workcell("unknown-action")] });
    expect(bundle.status).toBe("rejected");
    expect(validateProtocolPackSubmission(bundle)).toEqual([]);
  });
});

describe("report and bundle validation", () => {
  it("rejects unknown review schemas", () => {
    expect(validateProtocolPackReview({ ...reviewProtocolPack(manifest()), schema: "unknown" })).toContain(`schema must be ${PROTOCOL_PACK_REVIEW_SCHEMA}`);
  });

  it("rejects duplicate check ids", () => {
    const report = reviewProtocolPack(manifest());
    expect(validateProtocolPackReview({ ...report, checks: [...report.checks, report.checks[0]] }).join(" ")).toContain("must be unique");
  });

  it("rejects inconsistent review counts and pass state", () => {
    const report = reviewProtocolPack(manifest());
    expect(validateProtocolPackReview({ ...report, summary: { ...report.summary, total: 99 } })).toContain("summary.total must match checks length");
    expect(validateProtocolPackReview({ ...report, passed: false }).join(" ")).toContain("passed must match check statuses");
  });

  it("rejects a submission whose hash does not match its manifest", () => {
    const bundle = createProtocolPackSubmission(manifest());
    expect(validateProtocolPackSubmission({ ...bundle, manifest_sha256: "0".repeat(64), review: { ...bundle.review, manifest_sha256: "0".repeat(64) } }).join(" ")).toContain("must match canonical manifest JSON");
  });

  it("rejects a ready bundle with a failing review", () => {
    const bundle = createProtocolPackSubmission(manifest({ license: "" }));
    expect(validateProtocolPackSubmission({ ...bundle, status: "ready-for-review" }).join(" ")).toContain("require a passing review");
  });

  it("rejects a rejected bundle with a passing review", () => {
    const bundle = createProtocolPackSubmission(manifest());
    expect(validateProtocolPackSubmission({ ...bundle, status: "rejected" })).toContain("rejected submissions require a failing review");
  });
});

describe("JSON loader", () => {
  it("loads a valid pack", () => {
    expect(loadProtocolPack(tempFile("pack.json", JSON.stringify(manifest())))).toEqual(manifest());
  });

  it("throws a typed missing-file error", () => {
    const path = tempFile("missing.json");
    try {
      loadProtocolPack(path);
      expect.unreachable("expected load to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolPackLoadError);
      expect(error).toMatchObject({ code: "FILE_NOT_FOUND", path });
    }
  });

  it("throws a typed malformed-JSON error", () => {
    const path = tempFile("bad.json", "{ nope");
    expect(() => loadProtocolPack(path)).toThrow(ProtocolPackLoadError);
    try { loadProtocolPack(path); } catch (error) { expect(error).toMatchObject({ code: "MALFORMED_JSON", path }); }
  });

  it("throws a typed invalid-manifest error with diagnostics", () => {
    const path = tempFile("invalid.json", JSON.stringify(manifest({ schema: "unknown" })));
    try {
      loadProtocolPack(path);
      expect.unreachable("expected load to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_MANIFEST", path });
      expect((error as ProtocolPackLoadError).errors.join(" ")).toContain("schema must be");
    }
  });

  it("throws a typed read error for a directory", () => {
    const dir = tempFile("placeholder");
    mkdirSync(dir);
    try {
      loadProtocolPack(dir);
      expect.unreachable("expected load to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "READ_FAILED" });
    }
  });
});

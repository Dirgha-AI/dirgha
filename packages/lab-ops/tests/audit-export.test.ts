import { describe, expect, it } from "vitest";
import {
  AUDIT_EXPORT_SCHEMA,
  AUDIT_GENESIS_SHA256,
  LabOpsError,
  exportAuditLog,
  verifyAuditExport,
  type AuditEntry,
  type AuditExportManifest,
  type LabOpsErrorCode,
} from "../src/index.js";

const ENTRIES: AuditEntry[] = [
  { event: "run.started", actor: { id: "p-1", roles: ["operator"] }, seq: 1 },
  { event: "run.finished", seq: 2 },
];

function expectCode(action: () => unknown, code: LabOpsErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LabOpsError);
    expect((error as LabOpsError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

function linesOf(jsonl: string): string[] {
  return jsonl.length === 0 ? [] : jsonl.replace(/\n$/, "").split("\n");
}

describe("exportAuditLog", () => {
  it("writes canonical JSONL and a chained manifest", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES);
    expect(manifest.schema).toBe(AUDIT_EXPORT_SCHEMA);
    expect(AUDIT_EXPORT_SCHEMA).toBe("dirgha.lab.audit-export/1");
    expect(manifest.entries).toBe(2);
    expect(manifest.chain).toHaveLength(2);
    expect(manifest.chain[0]).toMatchObject({ seq: 0, prev_sha256: AUDIT_GENESIS_SHA256 });
    expect(manifest.chain[1]?.prev_sha256).toBe(manifest.chain[0]?.sha256);
    expect(manifest.chain[1]?.seq).toBe(1);
    expect(manifest.head_sha256).toBe(manifest.chain[1]?.sha256);
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(linesOf(jsonl)).toHaveLength(2);
    expect(linesOf(jsonl)[0]).toBe('{"actor":{"id":"p-1","roles":["operator"]},"event":"run.started","seq":1}');
  });

  it("is deterministic but sequence-bound for identical entries", () => {
    const first = exportAuditLog(ENTRIES);
    const second = exportAuditLog(ENTRIES);
    expect(second).toEqual(first);
    const duplicated = exportAuditLog([ENTRIES[0]!, ENTRIES[0]!]);
    expect(duplicated.manifest.chain[0]?.sha256).not.toBe(duplicated.manifest.chain[1]?.sha256);
    expect(exportAuditLog([ENTRIES[1]!, ENTRIES[0]!]).manifest.head_sha256).not.toBe(first.manifest.head_sha256);
  });

  it("exports an empty log with the genesis head", () => {
    const empty = exportAuditLog([]);
    expect(empty.jsonl).toBe("");
    expect(empty.manifest).toMatchObject({ entries: 0, head_sha256: AUDIT_GENESIS_SHA256, chain: [] });
    expect(verifyAuditExport(empty.jsonl, empty.manifest)).toEqual({ valid: true, errors: [] });
  });

  it("carries optional metadata and validates it", () => {
    const { manifest } = exportAuditLog(ENTRIES, { exported_at: "2026-12-16T10:00:00.000Z", tenant_id: "tenant-a" });
    expect(manifest.exported_at).toBe("2026-12-16T10:00:00.000Z");
    expect(manifest.tenant_id).toBe("tenant-a");
    expectCode(() => exportAuditLog(ENTRIES, { exported_at: "yesterday" }), "INVALID_INPUT");
    expectCode(() => exportAuditLog(ENTRIES, { tenant_id: "" }), "INVALID_INPUT");
  });

  it("rejects entries that are not plain JSON", () => {
    expectCode(() => exportAuditLog([{ at: undefined } as unknown as AuditEntry]), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([{ at: Number.NaN } as unknown as AuditEntry]), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([{ at: new Date() } as unknown as AuditEntry]), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([null as unknown as AuditEntry]), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog("entries" as unknown as AuditEntry[]), "AUDIT_EXPORT_INVALID");
  });
});

describe("verifyAuditExport", () => {
  it("accepts an untampered export", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES);
    expect(verifyAuditExport(jsonl, manifest)).toEqual({ valid: true, errors: [] });
  });

  it("detects a tampered entry", () => {
    const original = exportAuditLog(ENTRIES);
    const tampered = exportAuditLog([{ ...ENTRIES[0]!, event: "run.tampered" }, ENTRIES[1]!]);
    const lines = linesOf(original.jsonl);
    lines[0] = linesOf(tampered.jsonl)[0]!;
    const verdict = verifyAuditExport(`${lines.join("\n")}\n`, original.manifest);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("chain link 0 sha256 mismatch");
    expect(verdict.errors.join(" ")).toContain("chain link 1 prev_sha256 mismatch");
  });

  it("detects a reordered entry", () => {
    const original = exportAuditLog(ENTRIES);
    const lines = linesOf(original.jsonl);
    const verdict = verifyAuditExport(`${lines[1]}\n${lines[0]}\n`, original.manifest);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("sha256 mismatch");
  });

  it("detects truncation against an unchanged manifest", () => {
    const original = exportAuditLog(ENTRIES);
    const firstLine = linesOf(original.jsonl)[0]!;
    const verdict = verifyAuditExport(`${firstLine}\n`, original.manifest);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("manifest declares 2 entries but JSONL contains 1");
    expect(verdict.errors.join(" ")).toContain("manifest chain has 2 links");
    expect(verdict.errors.join(" ")).toContain("manifest head_sha256 does not match");
    expect(verifyAuditExport("", original.manifest).valid).toBe(false);
  });

  it("detects manifest tampering", () => {
    const original = exportAuditLog(ENTRIES);
    const headTampered: AuditExportManifest = { ...original.manifest, head_sha256: "f".repeat(64) };
    expect(verifyAuditExport(original.jsonl, headTampered).valid).toBe(false);

    const chainTampered = {
      ...original.manifest,
      chain: [{ ...original.manifest.chain[0]!, sha256: "f".repeat(64) }, original.manifest.chain[1]!],
    };
    const chainVerdict = verifyAuditExport(original.jsonl, chainTampered);
    expect(chainVerdict.valid).toBe(false);
    expect(chainVerdict.errors.join(" ")).toContain("chain link 0 sha256 mismatch");

    const countTampered: AuditExportManifest = { ...original.manifest, entries: 3 };
    expect(verifyAuditExport(original.jsonl, countTampered).errors.join(" ")).toContain("manifest declares 3 entries");

    const schemaTampered = { ...original.manifest, schema: "dirgha.lab.audit-export/2" } as unknown as AuditExportManifest;
    expect(verifyAuditExport(original.jsonl, schemaTampered).errors.join(" ")).toContain("manifest schema must be");
  });

  it("reports malformed manifests and JSONL as invalid instead of throwing", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES);
    expect(verifyAuditExport(jsonl, null as unknown as AuditExportManifest).valid).toBe(false);
    expect(verifyAuditExport(jsonl, [] as unknown as AuditExportManifest).valid).toBe(false);
    expect(verifyAuditExport(jsonl, { ...manifest, chain: [null] } as unknown as AuditExportManifest).valid).toBe(false);
    expect(verifyAuditExport("not json\n", manifest).valid).toBe(false);
    expect(verifyAuditExport("[1,2]\n", manifest).valid).toBe(false);
    expect(verifyAuditExport("\n", exportAuditLog([]).manifest).valid).toBe(false);
    expect(verifyAuditExport(7 as unknown as string, manifest).valid).toBe(false);
  });

  it("rejects non-canonical JSONL even when the value is unchanged", () => {
    const original = exportAuditLog(ENTRIES);
    const entry = ENTRIES[0]!;
    const reordered = JSON.stringify({ seq: entry.seq, event: entry.event, actor: entry.actor });
    const verdict = verifyAuditExport(`${reordered}\n`, original.manifest);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("not canonical JSON");
  });
});

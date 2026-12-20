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
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJz7YxUaUx1Ii6222Q1wZydruuf2HRT6szqY9eZQUK1A
-----END PRIVATE KEY-----
`;
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAAfTpXg0XAsCv4esHYITaxXvTRMHjOFTippcdcOPfDyM=
-----END PUBLIC KEY-----
`;
const OTHER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAJbYeS8E9uqKXmORQmGA/vjs4xwPB1NemFhcir9VTDGc=
-----END PUBLIC KEY-----
`;
const SIGN = { signingKey: PRIVATE_KEY, keyId: "audit-key-1" };
const VERIFY = { publicKey: PUBLIC_KEY };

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
    const { jsonl, manifest } = exportAuditLog(ENTRIES, SIGN);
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
    const first = exportAuditLog(ENTRIES, SIGN);
    const second = exportAuditLog(ENTRIES, SIGN);
    expect(second).toEqual(first);
    const duplicated = exportAuditLog([ENTRIES[0]!, ENTRIES[0]!], SIGN);
    expect(duplicated.manifest.chain[0]?.sha256).not.toBe(duplicated.manifest.chain[1]?.sha256);
    expect(exportAuditLog([ENTRIES[1]!, ENTRIES[0]!], SIGN).manifest.head_sha256).not.toBe(first.manifest.head_sha256);
  });

  it("exports an empty log with the genesis head", () => {
    const empty = exportAuditLog([], SIGN);
    expect(empty.jsonl).toBe("");
    expect(empty.manifest).toMatchObject({ entries: 0, head_sha256: AUDIT_GENESIS_SHA256, chain: [] });
    expect(verifyAuditExport(empty.jsonl, empty.manifest, VERIFY)).toEqual({ valid: true, errors: [] });
  });

  it("carries optional metadata and validates it", () => {
    const { manifest } = exportAuditLog(ENTRIES, { ...SIGN, exported_at: "2026-12-16T10:00:00.000Z", tenant_id: "tenant-a" });
    expect(manifest.exported_at).toBe("2026-12-16T10:00:00.000Z");
    expect(manifest.tenant_id).toBe("tenant-a");
    expectCode(() => exportAuditLog(ENTRIES, { ...SIGN, exported_at: "yesterday" }), "INVALID_INPUT");
    expectCode(() => exportAuditLog(ENTRIES, { ...SIGN, tenant_id: "" }), "INVALID_INPUT");
  });

  it("rejects entries that are not plain JSON", () => {
    expectCode(() => exportAuditLog([{ at: undefined } as unknown as AuditEntry], SIGN), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([{ at: Number.NaN } as unknown as AuditEntry], SIGN), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([{ at: new Date() } as unknown as AuditEntry], SIGN), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog([null as unknown as AuditEntry], SIGN), "AUDIT_EXPORT_INVALID");
    expectCode(() => exportAuditLog("entries" as unknown as AuditEntry[], SIGN), "AUDIT_EXPORT_INVALID");
  });
});

describe("verifyAuditExport", () => {
  it("accepts an untampered export", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES, SIGN);
    expect(verifyAuditExport(jsonl, manifest, VERIFY)).toEqual({ valid: true, errors: [] });
  });

  it("detects a tampered entry", () => {
    const original = exportAuditLog(ENTRIES, SIGN);
    const tampered = exportAuditLog([{ ...ENTRIES[0]!, event: "run.tampered" }, ENTRIES[1]!], SIGN);
    const lines = linesOf(original.jsonl);
    lines[0] = linesOf(tampered.jsonl)[0]!;
    const verdict = verifyAuditExport(`${lines.join("\n")}\n`, original.manifest, VERIFY);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("chain link 0 sha256 mismatch");
    expect(verdict.errors.join(" ")).toContain("chain link 1 prev_sha256 mismatch");
  });

  it("detects a reordered entry", () => {
    const original = exportAuditLog(ENTRIES, SIGN);
    const lines = linesOf(original.jsonl);
    const verdict = verifyAuditExport(`${lines[1]}\n${lines[0]}\n`, original.manifest, VERIFY);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("sha256 mismatch");
  });

  it("detects truncation against an unchanged manifest", () => {
    const original = exportAuditLog(ENTRIES, SIGN);
    const firstLine = linesOf(original.jsonl)[0]!;
    const verdict = verifyAuditExport(`${firstLine}\n`, original.manifest, VERIFY);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("manifest declares 2 entries but JSONL contains 1");
    expect(verdict.errors.join(" ")).toContain("manifest chain has 2 links");
    expect(verdict.errors.join(" ")).toContain("manifest head_sha256 does not match");
    expect(verifyAuditExport("", original.manifest, VERIFY).valid).toBe(false);
  });

  it("detects manifest tampering", () => {
    const original = exportAuditLog(ENTRIES, SIGN);
    const headTampered: AuditExportManifest = { ...original.manifest, head_sha256: "f".repeat(64) };
    expect(verifyAuditExport(original.jsonl, headTampered, VERIFY).valid).toBe(false);

    const chainTampered = {
      ...original.manifest,
      chain: [{ ...original.manifest.chain[0]!, sha256: "f".repeat(64) }, original.manifest.chain[1]!],
    };
    const chainVerdict = verifyAuditExport(original.jsonl, chainTampered, VERIFY);
    expect(chainVerdict.valid).toBe(false);
    expect(chainVerdict.errors.join(" ")).toContain("chain link 0 sha256 mismatch");

    const countTampered: AuditExportManifest = { ...original.manifest, entries: 3 };
    expect(verifyAuditExport(original.jsonl, countTampered, VERIFY).errors.join(" ")).toContain("manifest declares 3 entries");

    const schemaTampered = { ...original.manifest, schema: "dirgha.lab.audit-export/2" } as unknown as AuditExportManifest;
    expect(verifyAuditExport(original.jsonl, schemaTampered, VERIFY).errors.join(" ")).toContain("manifest schema must be");
  });

  it("reports malformed manifests and JSONL as invalid instead of throwing", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES, SIGN);
    expect(verifyAuditExport(jsonl, null as unknown as AuditExportManifest, VERIFY).valid).toBe(false);
    expect(verifyAuditExport(jsonl, [] as unknown as AuditExportManifest, VERIFY).valid).toBe(false);
    expect(verifyAuditExport(jsonl, { ...manifest, chain: [null] } as unknown as AuditExportManifest, VERIFY).valid).toBe(false);
    expect(verifyAuditExport("not json\n", manifest, VERIFY).valid).toBe(false);
    expect(verifyAuditExport("[1,2]\n", manifest, VERIFY).valid).toBe(false);
    expect(verifyAuditExport("\n", exportAuditLog([], SIGN).manifest).valid).toBe(false);
    expect(verifyAuditExport(7 as unknown as string, manifest, VERIFY).valid).toBe(false);
  });

  it("rejects non-canonical JSONL even when the value is unchanged", () => {
    const original = exportAuditLog(ENTRIES, SIGN);
    const entry = ENTRIES[0]!;
    const reordered = JSON.stringify({ seq: entry.seq, event: entry.event, actor: entry.actor });
    const verdict = verifyAuditExport(`${reordered}\n`, original.manifest, VERIFY);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toContain("not canonical JSON");
  });
});

describe("LB4 signed audit export and anchor hook", () => {
  it("requires a signing key by default and labels unsigned opt-in as unsigned-dev", () => {
    expectCode(() => exportAuditLog(ENTRIES), "AUDIT_SIGNING_KEY_REQUIRED");
    const unsigned = exportAuditLog(ENTRIES, { allowUnsigned: true });
    expect(unsigned.manifest.scheme).toBe("unsigned-dev");
    expect(unsigned.manifest.signature).toBeNull();
    expect(verifyAuditExport(unsigned.jsonl, unsigned.manifest).valid).toBe(false);
    expect(verifyAuditExport(unsigned.jsonl, unsigned.manifest, { allowUnsigned: true }))
      .toEqual({ valid: true, errors: [] });
  });

  it("signs exports with Ed25519 and rejects wrong keys or tampering", () => {
    const { jsonl, manifest } = exportAuditLog(ENTRIES, SIGN);
    expect(manifest.scheme).toBe("ed25519-v1");
    expect(manifest.key_id).toBe("audit-key-1");
    expect(manifest.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(verifyAuditExport(jsonl, manifest, VERIFY)).toEqual({ valid: true, errors: [] });
    expect(verifyAuditExport(jsonl, manifest, { publicKey: OTHER_PUBLIC_KEY }).valid).toBe(false);
    expect(verifyAuditExport(jsonl, manifest).valid).toBe(false);
    const chars = manifest.signature!.split("");
    chars[10] = chars[10] === "A" ? "B" : "A";
    const badSignature: AuditExportManifest = { ...manifest, signature: chars.join("") };
    expect(verifyAuditExport(jsonl, badSignature, VERIFY).valid).toBe(false);
    const tamperedAnchor: AuditExportManifest = { ...manifest, anchor: { type: "stub", ref: "a-1", anchored_sha256: "f".repeat(64) } };
    expect(verifyAuditExport(jsonl, tamperedAnchor, VERIFY).valid).toBe(false);
  });

  it("supports trust-store rotation and revocation for signed exports", () => {
    const store = {
      schema: "dirgha.lab.trust-store/1" as const,
      keys: [
        { key_id: "audit-key-1", public_key: PUBLIC_KEY, status: "active" as const },
        { key_id: "audit-key-2", public_key: OTHER_PUBLIC_KEY, status: "retired" as const },
      ],
    };
    const { jsonl, manifest } = exportAuditLog(ENTRIES, SIGN);
    expect(verifyAuditExport(jsonl, manifest, { trustStore: store, keyId: "audit-key-1", now: "2026-12-19T00:00:00.000Z" }))
      .toEqual({ valid: true, errors: [] });
    const revoked = {
      ...store,
      keys: store.keys.map((entry) => entry.key_id === "audit-key-1" ? { ...entry, status: "revoked" as const } : entry),
    };
    const verdict = verifyAuditExport(jsonl, manifest, { trustStore: revoked, keyId: "audit-key-1", now: "2026-12-19T00:00:00.000Z" });
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(" ")).toMatch(/revoked/);
  });

  it("invokes an anchor hook with the core manifest digest and binds the anchor", () => {
    const seen: string[] = [];
    const { jsonl, manifest } = exportAuditLog(ENTRIES, {
      ...SIGN,
      anchorHook: (input) => {
        seen.push(input.manifest_sha256);
        expect(input.entries).toBe(2);
        expect(input.head_sha256).toBe(manifestHead(input.manifest_sha256));
        return { type: "stub-anchor", ref: "anchor-1", anchored_sha256: input.manifest_sha256, anchored_at: "2026-12-19T00:00:00.000Z" };
      },
    });
    expect(seen).toHaveLength(1);
    expect(manifest.anchor).toMatchObject({ type: "stub-anchor", ref: "anchor-1" });
    expect(verifyAuditExport(jsonl, manifest, VERIFY)).toEqual({ valid: true, errors: [] });
    // A hook returning a mismatched digest is refused.
    expectCode(() => exportAuditLog(ENTRIES, {
      ...SIGN,
      anchorHook: () => ({ type: "stub", ref: "bad", anchored_sha256: "f".repeat(64) }),
    }), "AUDIT_EXPORT_INVALID");
  });
});

function manifestHead(_manifestSha256: string): string {
  return exportAuditLog(ENTRIES, SIGN).manifest.head_sha256;
}

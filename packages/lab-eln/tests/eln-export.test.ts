import { describe, expect, it } from "vitest";
import {
  ELN_ARCHIVE_MEDIA_TYPE,
  ELN_MIMETYPE,
  ElnError,
  ElnStore,
  RO_CRATE_METADATA_FILE,
  buildElnArchive,
  crc32,
  createZip,
  readZipEntries,
  validateElnArchive,
  verifyElnAuditExport,
  verifyElnRecordSnapshot,
  type ElnActor,
  type ElnArchiveOptions,
  type ElnErrorCode,
} from "../src/index.js";

const AUTHOR: ElnActor = { actor_id: "alice", roles: ["author"] };
const REVIEWER: ElnActor = { actor_id: "bob", roles: ["reviewer"] };
const APPROVER: ElnActor = { actor_id: "carol", roles: ["approver"] };
const OPTIONS: ElnArchiveOptions = {
  name: "Thermostability study",
  description: "Offline ELN export fixture",
  license: "Apache-2.0",
  exported_at: "2026-12-19T14:00:00.000Z",
  allowUnsigned: true,
};

function makeClock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 19, 14, 0, tick++)).toISOString();
}

function expectCode(action: () => unknown, code: ElnErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ElnError);
    expect((error as ElnError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

function populatedStore(): ElnStore {
  const store = new ElnStore({ clock: makeClock() });
  store.createRecord({
    record_id: "exp-1",
    kind: "experiment",
    title: "Thermostability run",
    actor: AUTHOR,
    reason: "initial entry",
    content: { sample_id: "sample-1", temp_c: 62.4 },
  });
  store.sign("exp-1", { actor: AUTHOR, meaning: "authored", components: ["a1", "a2"], reason: "submit" });
  store.sign("exp-1", { actor: REVIEWER, meaning: "reviewed", components: ["b1", "b2"], reason: "reviewed" });
  store.sign("exp-1", { actor: APPROVER, meaning: "approved", components: ["c1", "c2"], reason: "approved" });
  store.registerSample({ sample_id: "sample-1", name: "Protein aliquot A", actor: AUTHOR, reason: "registered", location: "freezer-1" });
  store.transferCustody("sample-1", { actor: AUTHOR, to_custodian: "bob", reason: "handoff" });
  return store;
}

function entriesOf(bytes: Uint8Array): Map<string, Uint8Array> {
  const result = readZipEntries(bytes);
  expect(result.errors).toEqual([]);
  return new Map(result.entries.map((entry) => [entry.name, entry.data]));
}

describe("ZIP container", () => {
  it("computes CRC-32 and round-trips deterministic stored entries", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    const first = createZip([
      { name: "a.txt", data: new TextEncoder().encode("hello") },
      { name: "dir/b.json", data: new TextEncoder().encode("{\"ok\":true}") },
    ]);
    const second = createZip([
      { name: "a.txt", data: new TextEncoder().encode("hello") },
      { name: "dir/b.json", data: new TextEncoder().encode("{\"ok\":true}") },
    ]);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
    const read = readZipEntries(first);
    expect(read.errors).toEqual([]);
    expect(read.entries.map((entry) => entry.name)).toEqual(["a.txt", "dir/b.json"]);
    expect(Buffer.from(read.entries[0]!.data).toString("utf8")).toBe("hello");
  });

  it("rejects unsafe or duplicate entry names and detects corrupt bytes", () => {
    const data = new TextEncoder().encode("x");
    expectCode(() => createZip([{ name: "../evil", data }]), "INVALID_EXPORT");
    expectCode(() => createZip([{ name: "/absolute", data }]), "INVALID_EXPORT");
    expectCode(() => createZip([{ name: "a", data }, { name: "a", data }]), "INVALID_EXPORT");
    const zip = createZip([{ name: "a.txt", data: new TextEncoder().encode("hello") }]);
    const corrupt = new Uint8Array(zip);
    const index = Buffer.from(corrupt).indexOf(Buffer.from("hello"));
    corrupt[index] = 0x48;
    expect(readZipEntries(corrupt).errors.join(" ")).toContain("CRC-32 mismatch");
    expect(readZipEntries(new Uint8Array([1, 2, 3])).errors.length).toBeGreaterThan(0);
  });
});

describe(".eln / RO-Crate export", () => {
  it("builds a valid deterministic .eln archive with mimetype first and RO-Crate metadata", () => {
    const store = populatedStore();
    const archive = buildElnArchive(store, OPTIONS);
    const second = buildElnArchive(store, OPTIONS);
    expect(Buffer.from(archive).equals(Buffer.from(second))).toBe(true);

    const validation = validateElnArchive(archive, { allowUnsigned: true });
    expect(validation).toEqual({
      valid: true,
      errors: [],
      entries: [
        "mimetype",
        RO_CRATE_METADATA_FILE,
        "data/records.json",
        "data/samples.json",
        "data/audit.jsonl",
        "data/audit-manifest.json",
      ],
    });
    expect(ELN_MIMETYPE).toBe(ELN_ARCHIVE_MEDIA_TYPE);

    const entries = entriesOf(archive);
    expect(Buffer.from(entries.get("mimetype")!).toString("utf8")).toBe("application/vnd.eln+zip");
    const metadata = JSON.parse(Buffer.from(entries.get(RO_CRATE_METADATA_FILE)!).toString("utf8")) as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(metadata["@context"]).toBe("https://w3id.org/ro/crate/1.1/context");
    expect(metadata["@graph"].some((node) => node["@id"] === "./" && node["@type"] === "Dataset")).toBe(true);
    expect(metadata["@graph"].some((node) => node["@id"] === "urn:dirgha:eln:record:exp-1")).toBe(true);
    expect(metadata["@graph"].some((node) => node["@id"] === "urn:dirgha:eln:sample:sample-1")).toBe(true);
    expect(metadata["@graph"].some((node) => node["@id"] === "urn:dirgha:eln:actor:alice" && node["@type"] === "Person")).toBe(true);

    const records = JSON.parse(Buffer.from(entries.get("data/records.json")!).toString("utf8")) as unknown[];
    expect(records).toHaveLength(1);
    expect(verifyElnRecordSnapshot(records[0]).valid).toBe(true);
    const manifest = JSON.parse(Buffer.from(entries.get("data/audit-manifest.json")!).toString("utf8"));
    const audit = verifyElnAuditExport(Buffer.from(entries.get("data/audit.jsonl")!).toString("utf8"), manifest, { allowUnsigned: true });
    expect(audit).toEqual({ valid: true, errors: [] });
  });

  it("rejects tampered archive bytes, file hashes and embedded records", () => {
    const archive = buildElnArchive(populatedStore(), OPTIONS);
    const entries = entriesOf(archive);

    // Raw byte tamper in stored data fails ZIP CRC-32.
    const corrupt = new Uint8Array(archive);
    const marker = Buffer.from(corrupt).indexOf(Buffer.from("Thermostability run"));
    expect(marker).toBeGreaterThan(0);
    corrupt[marker] = 0x58;
    expect(validateElnArchive(corrupt, { allowUnsigned: true }).valid).toBe(false);

    // Re-zipped changed records with stale metadata fails the RO-Crate sha256 binding.
    const tamperedRecords = Buffer.from(entries.get("data/records.json")!)
      .toString("utf8")
      .replace("Thermostability run", "Tampered run");
    const staleMetadataArchive = createZip([
      { name: "mimetype", data: entries.get("mimetype")! },
      { name: RO_CRATE_METADATA_FILE, data: entries.get(RO_CRATE_METADATA_FILE)! },
      { name: "data/records.json", data: new TextEncoder().encode(tamperedRecords) },
      { name: "data/samples.json", data: entries.get("data/samples.json")! },
      { name: "data/audit.jsonl", data: entries.get("data/audit.jsonl")! },
      { name: "data/audit-manifest.json", data: entries.get("data/audit-manifest.json")! },
    ]);
    const staleVerdict = validateElnArchive(staleMetadataArchive, { allowUnsigned: true });
    expect(staleVerdict.valid).toBe(false);
    expect(staleVerdict.errors.join(" ")).toContain("sha256 does not match");

    // Tampering record content inside records.json fails embedded record verification.
    const contentTampered = Buffer.from(entries.get("data/records.json")!)
      .toString("utf8")
      .replace("62.4", "99.9");
    const contentArchive = createZip([
      { name: "mimetype", data: entries.get("mimetype")! },
      { name: RO_CRATE_METADATA_FILE, data: entries.get(RO_CRATE_METADATA_FILE)! },
      { name: "data/records.json", data: new TextEncoder().encode(contentTampered) },
      { name: "data/samples.json", data: entries.get("data/samples.json")! },
      { name: "data/audit.jsonl", data: entries.get("data/audit.jsonl")! },
      { name: "data/audit-manifest.json", data: entries.get("data/audit-manifest.json")! },
    ]);
    const contentVerdict = validateElnArchive(contentArchive, { allowUnsigned: true });
    expect(contentVerdict.valid).toBe(false);
    expect(contentVerdict.errors.join(" ")).toContain("content_sha256");

    // Tampered audit line inside the archive fails the audit export verification.
    const auditTampered = Buffer.from(entries.get("data/audit.jsonl")!)
      .toString("utf8")
      .replace("initial entry", "forged entry");
    const auditArchive = createZip([
      { name: "mimetype", data: entries.get("mimetype")! },
      { name: RO_CRATE_METADATA_FILE, data: entries.get(RO_CRATE_METADATA_FILE)! },
      { name: "data/records.json", data: entries.get("data/records.json")! },
      { name: "data/samples.json", data: entries.get("data/samples.json")! },
      { name: "data/audit.jsonl", data: new TextEncoder().encode(auditTampered) },
      { name: "data/audit-manifest.json", data: entries.get("data/audit-manifest.json")! },
    ]);
    expect(validateElnArchive(auditArchive, { allowUnsigned: true }).valid).toBe(false);
  });

  it("rejects malformed archives and invalid options without throwing", () => {
    const store = populatedStore();
    expect(validateElnArchive(null).valid).toBe(false);
    expect(validateElnArchive(new Uint8Array([0, 1, 2])).valid).toBe(false);
    expect(validateElnArchive(new TextEncoder().encode("not a zip")).valid).toBe(false);

    const archive = buildElnArchive(store, OPTIONS);
    const entries = entriesOf(archive);
    const missingMetadata = createZip([
      { name: "mimetype", data: entries.get("mimetype")! },
    ]);
    expect(validateElnArchive(missingMetadata).errors.join(" ")).toContain("ro-crate-metadata.json is missing");

    const wrongMimetype = createZip([
      { name: "mimetype", data: new TextEncoder().encode("application/zip") },
      { name: RO_CRATE_METADATA_FILE, data: entries.get(RO_CRATE_METADATA_FILE)! },
      ...["data/records.json", "data/samples.json", "data/audit.jsonl", "data/audit-manifest.json"]
        .map((name) => ({ name, data: entries.get(name)! })),
    ]);
    expect(validateElnArchive(wrongMimetype).errors.join(" ")).toContain("mimetype must be");

    const metadataFirst = createZip([
      { name: RO_CRATE_METADATA_FILE, data: entries.get(RO_CRATE_METADATA_FILE)! },
      { name: "mimetype", data: entries.get("mimetype")! },
      ...["data/records.json", "data/samples.json", "data/audit.jsonl", "data/audit-manifest.json"]
        .map((name) => ({ name, data: entries.get(name)! })),
    ]);
    expect(validateElnArchive(metadataFirst).errors.join(" ")).toContain("mimetype must be the first");

    expectCode(() => buildElnArchive(store, { name: "  " }), "INVALID_INPUT");
    expectCode(() => buildElnArchive(store, { name: "x", exported_at: "yesterday" }), "INVALID_TIMESTAMP");
    expectCode(() => buildElnArchive({} as unknown as ElnStore, OPTIONS), "INVALID_INPUT");
  });
});

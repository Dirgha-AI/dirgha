/** Offline tests for the local artifact store and the ELN record model. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ELN_RECORD_SCHEMA, LAB_ARTIFACT_INDEX_SCHEMA, LocalArtifactStore, appendElnEntry, createElnRecord, exportElnRecord, sealElnRecord, validateElnRecord, } from "../src/index.js";
const testsDir = fileURLToPath(new URL(".", import.meta.url));
let scratch;
beforeEach(async () => {
    scratch = await mkdtemp(join(testsDir, ".tmp-artifacts-"));
});
afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
});
const CREATED_AT = "2026-01-01T00:00:00Z";
describe("LocalArtifactStore", () => {
    it("stores bytes once, reads them back and keeps the index sorted", async () => {
        const store = new LocalArtifactStore(join(scratch, "store"));
        const first = await store.put({ kind: "protocol", media_type: "application/json", data: "{\"a\":1}", created_at: CREATED_AT });
        const duplicate = await store.put({ kind: "protocol", media_type: "application/json", data: "{\"a\":1}", created_at: CREATED_AT });
        const second = await store.put({ kind: "note", media_type: "text/plain", data: "hello", created_at: CREATED_AT });
        expect(duplicate).toEqual(first);
        expect(await store.list()).toHaveLength(2);
        const ids = (await store.list()).map((artifact) => artifact.artifact_id);
        expect(ids).toEqual([...ids].sort());
        const stored = await store.get(first.artifact_id);
        expect(stored.data.toString("utf8")).toBe("{\"a\":1}");
        expect(stored.artifact.sha256).toBe(first.artifact_id);
        expect(await store.has(second.artifact_id)).toBe(true);
        const index = JSON.parse(await readFile(join(scratch, "store", "index.json"), "utf8"));
        expect(index.schema).toBe(LAB_ARTIFACT_INDEX_SCHEMA);
    });
    it("verifies a clean store and reports the schema version", async () => {
        const store = new LocalArtifactStore(join(scratch, "store"));
        await store.put({ kind: "evidence", media_type: "application/json", data: "{}", created_at: CREATED_AT });
        const verification = await store.verify();
        expect(verification).toEqual({ ok: true, checked: 1, schema_version: LAB_ARTIFACT_INDEX_SCHEMA, errors: [] });
    });
    it("fails closed when an object is tampered with", async () => {
        const store = new LocalArtifactStore(join(scratch, "store"));
        const artifact = await store.put({ kind: "protocol", media_type: "application/json", data: "original", created_at: CREATED_AT });
        await writeFile(join(scratch, "store", "objects", artifact.artifact_id), "tampered");
        await expect(store.get(artifact.artifact_id)).rejects.toThrow(/does not match/);
        const verification = await store.verify();
        expect(verification.ok).toBe(false);
        expect(verification.errors).toHaveLength(1);
    });
    it("rejects unknown artifacts, empty roots and invalid manifests", async () => {
        expect(() => new LocalArtifactStore("  ")).toThrow(/root/);
        const store = new LocalArtifactStore(join(scratch, "store"));
        await expect(store.get("a".repeat(64))).rejects.toThrow(/Unknown artifact/);
        await expect(store.put({ kind: "", media_type: "text/plain", data: "x" })).rejects.toThrow(/kind/);
    });
});
describe("ELN record model", () => {
    const entry = (id) => ({
        entry_id: id,
        kind: "note",
        title: `Entry ${id}`,
        created_at: CREATED_AT,
        body: "Offline note.",
    });
    it("creates a deterministic record and appends immutable entries", () => {
        const record = createElnRecord({ title: "Run notebook", created_at: CREATED_AT });
        const same = createElnRecord({ title: "Run notebook", created_at: CREATED_AT });
        expect(record.record_id).toBe(same.record_id);
        expect(record.schema).toBe(ELN_RECORD_SCHEMA);
        const appended = appendElnEntry(record, entry("e1"));
        expect(record.entries).toHaveLength(0);
        expect(appended.entries).toHaveLength(1);
        expect(() => appendElnEntry(appended, entry("e1"))).toThrow(/already exists/);
    });
    it("seals canonically and changes the seal when the record changes", () => {
        const record = createElnRecord({ title: "Run notebook", created_at: CREATED_AT });
        const seal = sealElnRecord(record);
        expect(seal).toEqual(sealElnRecord(record));
        expect(seal.entry_count).toBe(0);
        expect(sealElnRecord(appendElnEntry(record, entry("e1"))).record_sha256).not.toBe(seal.record_sha256);
    });
    it("exports deterministic JSON and rejects invalid records", () => {
        const record = appendElnEntry(createElnRecord({ title: "Run notebook", created_at: CREATED_AT }), entry("e1"));
        const exported = exportElnRecord(record);
        expect(exported.endsWith("\n")).toBe(true);
        expect(validateElnRecord(JSON.parse(exported))).toEqual([]);
        expect(exportElnRecord(record)).toBe(exported);
        const invalid = { ...record, entries: [{ ...entry("e1"), kind: "unknown" }, entry("e1")] };
        expect(validateElnRecord(invalid).join("\n")).toMatch(/kind is unknown/);
        expect(validateElnRecord(invalid).join("\n")).toMatch(/must be unique/);
        expect(() => exportElnRecord(invalid)).toThrow(/Invalid ELN record/);
    });
});

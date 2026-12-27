import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SPEECH_PACKS,
  createFileSpeechPackStore,
  createMemorySpeechPackStore,
  downloadSpeechPack,
  getSpeechPackStatus,
  installedLanguageCoverage,
  readVerifiedSpeechPackBytes,
  removeSpeechPack,
  sha256Hex,
  speechPackById,
  speechPacksForLanguage,
  validateSpeechPackManifest,
  verifySpeechPackBytes,
  type SpeechPack,
  type SpeechPackFetcher,
} from "../speech-packs.js";

const FIXTURE = new TextEncoder().encode("dirgha-offline-pack-fixture-v1");
const FIXTURE_SHA256 = "e2f4b0e2f0e2e3a5b1c1b8c3f4a5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7";

function fixturePack(overrides: Partial<SpeechPack> = {}): SpeechPack {
  return {
    id: "fixture-en",
    modelId: "fixture-model-en",
    name: "Fixture English pack",
    languages: ["en"],
    sizeBytes: FIXTURE.byteLength,
    sha256: FIXTURE_SHA256,
    licence: "Apache-2.0",
    licenceUrl: "https://example.invalid/licence",
    provenance: "offline test fixture",
    sourceUrl: "https://example.invalid/fixture-en.bin",
    runtime: "fake local adapter",
    review: "unverified",
    weightsVerified: true,
    ...overrides,
  };
}

function offlineFetcher(bytes: Uint8Array, calls?: { count: number }): SpeechPackFetcher {
  return async () => {
    if (calls) calls.count += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
    };
  };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("speech pack manifest", () => {
  it("ships a registered pack with model id, language, size, checksum and licence/provenance source", () => {
    expect(SPEECH_PACKS.length).toBeGreaterThanOrEqual(1);
    const pack = SPEECH_PACKS[0]!;
    expect(pack.modelId.length).toBeGreaterThan(0);
    expect(pack.languages).toContain("en");
    expect(pack.sizeBytes).toBeGreaterThan(0);
    expect(pack.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(pack.licence).toBe("Apache-2.0");
    expect(pack.provenance).toContain("checksum");
    expect(pack.licenceUrl).toMatch(/^https:\/\//);
    expect(speechPackById(pack.id)).toEqual(pack);
    expect(speechPacksForLanguage("en-IN")).toEqual([pack]);
    expect(speechPacksForLanguage("hi")).toEqual([]);
  });

  it("rejects entries with missing licence or provenance and duplicate ids", () => {
    expect(() => validateSpeechPackManifest([fixturePack({ licence: "" })])).toThrow();
    expect(() => validateSpeechPackManifest([fixturePack({ provenance: "" })])).toThrow();
    const withoutLicence = { ...fixturePack() } as Partial<SpeechPack>;
    delete withoutLicence.licence;
    expect(() => validateSpeechPackManifest([withoutLicence])).toThrow();
    expect(() => validateSpeechPackManifest([fixturePack(), fixturePack()])).toThrow(/duplicate/);
    expect(() => validateSpeechPackManifest([fixturePack({ sha256: "abc" })])).toThrow(/sha256/);
    expect(() => validateSpeechPackManifest([fixturePack({ sourceUrl: "http://insecure.invalid/x" })])).toThrow();
  });

  it("hashes bytes with standard SHA-256", () => {
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("speech pack verify + manager", () => {
  it("downloads through an injectable offline fetcher, verifies checksum and reports local status", async () => {
    const store = createMemorySpeechPackStore();
    const calls = { count: 0 };
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const result = await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(FIXTURE, calls), now: () => new Date("2026-12-27T00:00:00.000Z") });
    expect(result.ok).toBe(true);
    expect(calls.count).toBe(1);
    if (result.ok) expect(result.sha256).toBe(pack.sha256);
    const status = await getSpeechPackStatus(pack.id, store);
    expect(status).toMatchObject({ packId: pack.id, state: "installed", sha256: pack.sha256, sizeBytes: FIXTURE.byteLength });
    expect(store.storedBytes(pack.id)).toEqual(FIXTURE);
    const verified = await readVerifiedSpeechPackBytes(pack, store);
    expect(verified?.sha256).toBe(pack.sha256);
    expect(await installedLanguageCoverage([pack], store)).toEqual(["en"]);
  });

  it("rejects tampered bytes and stores nothing", async () => {
    const store = createMemorySpeechPackStore();
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const tampered = new TextEncoder().encode("dirgha-offline-pack-fixture-v2");
    const result = await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(tampered) });
    expect(result).toMatchObject({ ok: false, reason: "checksum_mismatch" });
    expect(store.storedBytes(pack.id)).toBeUndefined();
    expect((await getSpeechPackStatus(pack.id, store)).state).toBe("failed");
    expect(await readVerifiedSpeechPackBytes(pack, store)).toBeUndefined();
    const verify = verifySpeechPackBytes(pack, tampered);
    expect(verify).toMatchObject({ ok: false, reason: "checksum_mismatch", expected: pack.sha256 });
  });

  it("rejects oversize payloads without storing", async () => {
    const store = createMemorySpeechPackStore();
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const oversize = new Uint8Array(FIXTURE.byteLength + 1);
    oversize.set(FIXTURE);
    const result = await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(oversize) });
    expect(result).toMatchObject({ ok: false, reason: "oversize" });
    expect(store.storedBytes(pack.id)).toBeUndefined();
    expect((await getSpeechPackStatus(pack.id, store)).state).toBe("failed");
  });

  it("rejects missing licence/provenance before any fetcher call", async () => {
    const store = createMemorySpeechPackStore();
    const calls = { count: 0 };
    const noLicence = fixturePack({ licence: "" });
    const noProvenance = fixturePack({ id: "fixture-no-provenance", provenance: "   " });
    const first = await downloadSpeechPack(noLicence, { store, fetcher: offlineFetcher(FIXTURE, calls) });
    const second = await downloadSpeechPack(noProvenance, { store, fetcher: offlineFetcher(FIXTURE, calls) });
    expect(first).toMatchObject({ ok: false, reason: "missing_licence" });
    expect(second).toMatchObject({ ok: false, reason: "missing_provenance" });
    expect(calls.count).toBe(0);
    expect(store.storedBytes(noLicence.id)).toBeUndefined();
    expect(store.storedBytes(noProvenance.id)).toBeUndefined();
  });

  it("maps HTTP errors and aborts to honest failures", async () => {
    const store = createMemorySpeechPackStore();
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const httpFail: SpeechPackFetcher = async () => ({ ok: false, status: 503, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) });
    expect(await downloadSpeechPack(pack, { store, fetcher: httpFail })).toMatchObject({ ok: false, reason: "http_error" });
    const controller = new AbortController();
    controller.abort();
    expect(await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(FIXTURE), signal: controller.signal })).toMatchObject({ ok: false, reason: "aborted" });
  });

  it("removes bytes and status cleanly and coverage drops to installed packs only", async () => {
    const store = createMemorySpeechPackStore();
    const en = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const hi = fixturePack({ id: "fixture-hi", modelId: "fixture-model-hi", name: "Fixture Hindi pack", languages: ["hi"], sha256: sha256Hex(FIXTURE) });
    expect(await downloadSpeechPack(en, { store, fetcher: offlineFetcher(FIXTURE) })).toMatchObject({ ok: true });
    expect(await downloadSpeechPack(hi, { store, fetcher: offlineFetcher(FIXTURE) })).toMatchObject({ ok: true });
    expect(await installedLanguageCoverage([en, hi], store)).toEqual(["en", "hi"]);
    const removed = await removeSpeechPack(en.id, { store, now: () => new Date("2026-12-27T01:00:00.000Z") });
    expect(removed).toMatchObject({ packId: en.id, state: "not_installed" });
    expect(store.storedBytes(en.id)).toBeUndefined();
    expect(await installedLanguageCoverage([en, hi], store)).toEqual(["hi"]);
  });

  it("never touches the global network when an offline fetcher is injected", async () => {
    globalThis.fetch = (() => {
      throw new Error("unexpected network call");
    }) as typeof fetch;
    const store = createMemorySpeechPackStore();
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const result = await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(FIXTURE) });
    expect(result).toMatchObject({ ok: true });
  });

  it("file store persists status and verified bytes under the pack directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-packs-"));
    const store = createFileSpeechPackStore({ dir });
    const pack = fixturePack({ sha256: sha256Hex(FIXTURE) });
    const result = await downloadSpeechPack(pack, { store, fetcher: offlineFetcher(FIXTURE) });
    expect(result.ok).toBe(true);
    const reopened = createFileSpeechPackStore({ dir });
    expect(await getSpeechPackStatus(pack.id, reopened)).toMatchObject({ state: "installed", sha256: pack.sha256 });
    expect(await readVerifiedSpeechPackBytes(pack, reopened)).toMatchObject({ sha256: pack.sha256 });
    expect(readdirSync(dir).sort()).toEqual(["fixture-en.bin", "status.json"]);
    await removeSpeechPack(pack.id, { store: reopened });
    expect(await getSpeechPackStatus(pack.id, reopened)).toMatchObject({ state: "not_installed" });
    expect(readdirSync(dir)).toEqual(["status.json"]);
  });
});

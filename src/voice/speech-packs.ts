/**
 * Offline speech pack manifest + manager.
 *
 * Ported from Sancho's apps/web/src/models/speech-packs.ts with a Node file
 * store instead of the browser Cache API. A speech pack is a model archive
 * with a registered SHA-256 checksum and an explicit licence/provenance
 * record. Downloads are fail-closed: bytes are only written to local storage
 * after licence/provenance, size and checksum checks pass. Nothing here
 * downloads weights unless the caller invokes `downloadSpeechPack` with a
 * pack entry.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SpeechPackReview = "reviewed" | "machine_draft" | "unverified";

export interface SpeechPack {
  readonly id: string;
  readonly modelId: string;
  readonly name: string;
  readonly languages: readonly string[];
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly licence: string;
  readonly licenceUrl: string;
  readonly provenance: string;
  readonly sourceUrl: string;
  readonly runtime: string;
  readonly review: SpeechPackReview;
  readonly weightsVerified: boolean;
}

export type SpeechPackInstallState = "not_installed" | "downloading" | "installed" | "failed" | "removing";

export interface SpeechPackStatus {
  readonly packId: string;
  readonly state: SpeechPackInstallState;
  readonly updatedAt: string;
  readonly sha256?: string;
  readonly sizeBytes?: number;
  readonly installedAt?: string;
  readonly error?: string;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const REVIEW_VALUES: ReadonlySet<string> = new Set(["reviewed", "machine_draft", "unverified"]);
const STATES: ReadonlySet<string> = new Set(["not_installed", "downloading", "installed", "failed", "removing"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function parseSpeechPack(raw: unknown): SpeechPack {
  if (!isRecord(raw)) throw new Error("speech pack entry must be an object");
  const id = raw.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new Error(`invalid speech pack id: ${String(id)}`);
  const modelId = raw.modelId;
  if (typeof modelId !== "string" || modelId.length === 0) throw new Error(`speech pack ${id}: missing modelId`);
  const name = raw.name;
  if (typeof name !== "string" || name.length === 0) throw new Error(`speech pack ${id}: missing name`);
  const languages = raw.languages;
  if (!Array.isArray(languages) || languages.length === 0 || !languages.every((l) => typeof l === "string" && l.length > 0)) {
    throw new Error(`speech pack ${id}: missing languages`);
  }
  const sizeBytes = raw.sizeBytes;
  if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    throw new Error(`speech pack ${id}: invalid sizeBytes`);
  }
  const sha256 = raw.sha256;
  if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) throw new Error(`speech pack ${id}: invalid sha256`);
  const licence = raw.licence;
  if (typeof licence !== "string" || licence.trim().length === 0) throw new Error(`speech pack ${id}: missing licence`);
  const licenceUrl = raw.licenceUrl;
  if (!isHttpsUrl(licenceUrl)) throw new Error(`speech pack ${id}: missing licenceUrl`);
  const provenance = raw.provenance;
  if (typeof provenance !== "string" || provenance.trim().length === 0) throw new Error(`speech pack ${id}: missing provenance`);
  const sourceUrl = raw.sourceUrl;
  if (!isHttpsUrl(sourceUrl)) throw new Error(`speech pack ${id}: missing sourceUrl`);
  const runtime = raw.runtime;
  if (typeof runtime !== "string" || runtime.length === 0) throw new Error(`speech pack ${id}: missing runtime`);
  const review = raw.review;
  if (typeof review !== "string" || !REVIEW_VALUES.has(review)) throw new Error(`speech pack ${id}: invalid review`);
  const weightsVerified = raw.weightsVerified;
  if (typeof weightsVerified !== "boolean") throw new Error(`speech pack ${id}: missing weightsVerified`);
  return {
    id,
    modelId,
    name,
    languages: languages as string[],
    sizeBytes,
    sha256,
    licence,
    licenceUrl,
    provenance,
    sourceUrl,
    runtime,
    review: review as SpeechPackReview,
    weightsVerified,
  };
}

export function validateSpeechPackManifest(raw: unknown): readonly SpeechPack[] {
  if (!Array.isArray(raw)) throw new Error("speech pack manifest must be an array");
  const packs = raw.map(parseSpeechPack);
  const ids = new Set<string>();
  for (const pack of packs) {
    if (ids.has(pack.id)) throw new Error(`duplicate speech pack id: ${pack.id}`);
    ids.add(pack.id);
  }
  return packs;
}

/**
 * Registered offline speech packs. Checksums are copied from the upstream
 * release checksum file; no weights are bundled in this repository. The
 * optional runtime adapter still has to be installed and enabled on device
 * before transcription can run.
 */
export const SPEECH_PACKS: readonly SpeechPack[] = validateSpeechPackManifest([
  {
    id: "streaming-zipformer-en-20m-mobile",
    modelId: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17-mobile",
    name: "Offline English speech pack (streaming, 20M mobile)",
    languages: ["en"],
    sizeBytes: 107_569_151,
    sha256: "753a5362538539212442efbfb8dd5748db82e35e7deaec5330f49c56e81e40fd",
    licence: "Apache-2.0",
    licenceUrl: "https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE",
    provenance: "sherpa-onnx asr-models release asset; checksum recorded from upstream checksum.txt",
    sourceUrl: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17-mobile.tar.bz2",
    runtime: "sherpa-onnx optional on-device runtime (not bundled in this build)",
    review: "unverified",
    weightsVerified: true,
  },
]);

export function speechPackById(packId: string, manifest: readonly SpeechPack[] = SPEECH_PACKS): SpeechPack | undefined {
  return manifest.find((pack) => pack.id === packId);
}

export function speechPacksForLanguage(languageTag: string, manifest: readonly SpeechPack[] = SPEECH_PACKS): readonly SpeechPack[] {
  const tag = languageTag.trim().toLowerCase();
  const base = tag.split("-")[0] ?? tag;
  return manifest.filter((pack) =>
    pack.languages.some((language) => {
      const candidate = language.trim().toLowerCase();
      return candidate === tag || candidate === base;
    }),
  );
}

export interface SpeechPackStore {
  getStatus(packId: string): SpeechPackStatus | undefined | Promise<SpeechPackStatus | undefined>;
  setStatus(status: SpeechPackStatus): void | Promise<void>;
  listStatuses(): readonly SpeechPackStatus[] | Promise<readonly SpeechPackStatus[]>;
  readBytes(packId: string): Uint8Array | undefined | Promise<Uint8Array | undefined>;
  writeBytes(packId: string, bytes: Uint8Array): void | Promise<void>;
  removeBytes(packId: string): void | Promise<void>;
}

export interface MemorySpeechPackStore extends SpeechPackStore {
  storedBytes(packId: string): Uint8Array | undefined;
  storedStatuses(): readonly SpeechPackStatus[];
}

export function createMemorySpeechPackStore(): MemorySpeechPackStore {
  const bytes = new Map<string, Uint8Array>();
  const statuses = new Map<string, SpeechPackStatus>();
  return {
    getStatus: (packId) => {
      const status = statuses.get(packId);
      return status ? { ...status } : undefined;
    },
    setStatus: (status) => {
      statuses.set(status.packId, { ...status });
    },
    listStatuses: () => [...statuses.values()].map((status) => ({ ...status })),
    readBytes: (packId) => bytes.get(packId),
    writeBytes: (packId, data) => {
      bytes.set(packId, new Uint8Array(data));
    },
    removeBytes: (packId) => {
      bytes.delete(packId);
    },
    storedBytes: (packId) => bytes.get(packId),
    storedStatuses: () => [...statuses.values()].map((status) => ({ ...status })),
  };
}

/** Default on-disk location for speech packs: ~/.dirgha/voice/packs. */
export function speechPacksDir(): string {
  return join(homedir(), ".dirgha", "voice", "packs");
}

function parseStatuses(raw: unknown): SpeechPackStatus[] {
  if (!Array.isArray(raw)) return [];
  const out: SpeechPackStatus[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.packId !== "string" || typeof item.state !== "string" || !STATES.has(item.state)) continue;
    if (typeof item.updatedAt !== "string") continue;
    out.push({
      packId: item.packId,
      state: item.state as SpeechPackInstallState,
      updatedAt: item.updatedAt,
      ...(typeof item.sha256 === "string" && SHA256_PATTERN.test(item.sha256) ? { sha256: item.sha256 } : {}),
      ...(typeof item.sizeBytes === "number" && Number.isInteger(item.sizeBytes) && item.sizeBytes >= 0 ? { sizeBytes: item.sizeBytes } : {}),
      ...(typeof item.installedAt === "string" ? { installedAt: item.installedAt } : {}),
      ...(typeof item.error === "string" && item.error.length > 0 ? { error: item.error } : {}),
    });
  }
  return out;
}

/**
 * Node file store: small status records live in `<dir>/status.json`; verified
 * model bytes live in `<dir>/<packId>.bin` (written atomically via a temp
 * file). The directory is created 0700 and files 0600.
 */
export function createFileSpeechPackStore(options: { readonly dir?: string } = {}): SpeechPackStore {
  const dir = options.dir ?? speechPacksDir();
  const statusPath = join(dir, "status.json");
  const ensureDir = (): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  };
  const readStatuses = (): SpeechPackStatus[] => {
    if (!existsSync(statusPath)) return [];
    try {
      return parseStatuses(JSON.parse(readFileSync(statusPath, "utf8")) as unknown);
    } catch {
      return [];
    }
  };
  const writeStatuses = (statuses: readonly SpeechPackStatus[]): void => {
    ensureDir();
    const tmp = `${statusPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(statuses, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, statusPath);
  };
  const bytesPath = (packId: string): string => join(dir, `${packId}.bin`);
  return {
    getStatus: (packId) => readStatuses().find((status) => status.packId === packId),
    setStatus: (status) => {
      writeStatuses([...readStatuses().filter((item) => item.packId !== status.packId), status]);
    },
    listStatuses: () => readStatuses(),
    readBytes: (packId) => {
      const path = bytesPath(packId);
      if (!existsSync(path)) return undefined;
      return new Uint8Array(readFileSync(path));
    },
    writeBytes: (packId, bytes) => {
      ensureDir();
      const path = bytesPath(packId);
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, bytes, { mode: 0o600 });
      renameSync(tmp, path);
    },
    removeBytes: (packId) => {
      rmSync(bytesPath(packId), { force: true });
    },
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type SpeechPackVerifyFailure = "missing_licence" | "missing_provenance" | "invalid_sha256" | "empty" | "oversize" | "checksum_mismatch";

export type SpeechPackVerifyResult =
  | { readonly ok: true; readonly sha256: string; readonly sizeBytes: number }
  | { readonly ok: false; readonly reason: SpeechPackVerifyFailure; readonly expected?: string; readonly actual?: string };

export function verifySpeechPackBytes(pack: SpeechPack, bytes: Uint8Array): SpeechPackVerifyResult {
  if (pack.licence.trim().length === 0 || pack.licenceUrl.trim().length === 0) return { ok: false, reason: "missing_licence" };
  if (pack.provenance.trim().length === 0 || pack.sourceUrl.trim().length === 0) return { ok: false, reason: "missing_provenance" };
  if (!SHA256_PATTERN.test(pack.sha256)) return { ok: false, reason: "invalid_sha256" };
  if (bytes.byteLength === 0) return { ok: false, reason: "empty" };
  if (bytes.byteLength > pack.sizeBytes) return { ok: false, reason: "oversize" };
  const actual = sha256Hex(bytes);
  if (actual !== pack.sha256) return { ok: false, reason: "checksum_mismatch", expected: pack.sha256, actual };
  return { ok: true, sha256: actual, sizeBytes: bytes.byteLength };
}

export interface SpeechPackFetchResponse {
  readonly ok: boolean;
  readonly status?: number;
  readonly headers?: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type SpeechPackFetcher = (url: string, init?: { readonly signal?: AbortSignal }) => Promise<SpeechPackFetchResponse>;

export type SpeechPackDownloadFailure =
  | "aborted"
  | "missing_licence"
  | "missing_provenance"
  | "invalid_sha256"
  | "empty"
  | "oversize"
  | "checksum_mismatch"
  | "http_error"
  | "network_error"
  | "storage_error";

export interface DownloadSpeechPackOptions {
  readonly store: SpeechPackStore;
  /** Injectable fetcher. Tests pass an offline fixture fetcher; default uses global fetch. */
  readonly fetcher?: SpeechPackFetcher;
  /** Optional caller cap; effective limit is the smaller of this and the manifest size. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
}

export type SpeechPackDownloadResult =
  | { readonly ok: true; readonly status: SpeechPackStatus; readonly sha256: string }
  | { readonly ok: false; readonly reason: SpeechPackDownloadFailure; readonly message?: string };

const defaultFetcher: SpeechPackFetcher = (url, init) => fetch(url, init?.signal ? { signal: init.signal } : undefined);

export async function downloadSpeechPack(pack: SpeechPack, options: DownloadSpeechPackOptions): Promise<SpeechPackDownloadResult> {
  const { store } = options;
  const now = options.now ?? (() => new Date());
  const fail = async (reason: SpeechPackDownloadFailure, message?: string): Promise<SpeechPackDownloadResult> => {
    try {
      await store.setStatus({ packId: pack.id, state: "failed", updatedAt: now().toISOString(), error: reason });
    } catch {
      // Status persistence is best-effort on failure paths; the typed reason is still returned.
    }
    return message === undefined ? { ok: false, reason } : { ok: false, reason, message };
  };

  if (options.signal?.aborted) return fail("aborted");
  if (pack.licence.trim().length === 0 || pack.licenceUrl.trim().length === 0) return fail("missing_licence");
  if (pack.provenance.trim().length === 0 || pack.sourceUrl.trim().length === 0) return fail("missing_provenance");
  if (!SHA256_PATTERN.test(pack.sha256)) return fail("invalid_sha256");
  const limit = Math.min(pack.sizeBytes, options.maxBytes ?? pack.sizeBytes);
  const fetcher = options.fetcher ?? defaultFetcher;

  let response: SpeechPackFetchResponse;
  try {
    await store.setStatus({ packId: pack.id, state: "downloading", updatedAt: now().toISOString() });
    response = await fetcher(pack.sourceUrl, options.signal ? { signal: options.signal } : undefined);
  } catch (error) {
    if (options.signal?.aborted) return fail("aborted");
    return fail("network_error", error instanceof Error ? error.message : undefined);
  }
  if (!response.ok) return fail("http_error", `HTTP ${response.status ?? "error"}`);

  const declared = response.headers?.get("content-length");
  if (declared !== null && declared !== undefined) {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > limit) return fail("oversize");
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (options.signal?.aborted) return fail("aborted");
    return fail("network_error", error instanceof Error ? error.message : undefined);
  }
  if (options.signal?.aborted) return fail("aborted");
  if (bytes.byteLength > limit) return fail("oversize");

  const verified = verifySpeechPackBytes(pack, bytes);
  if (!verified.ok) return fail(verified.reason);

  try {
    await store.writeBytes(pack.id, bytes);
    const timestamp = now().toISOString();
    const status: SpeechPackStatus = {
      packId: pack.id,
      state: "installed",
      updatedAt: timestamp,
      installedAt: timestamp,
      sha256: verified.sha256,
      sizeBytes: bytes.byteLength,
    };
    await store.setStatus(status);
    return { ok: true, status, sha256: verified.sha256 };
  } catch (error) {
    try {
      await store.removeBytes(pack.id);
    } catch {
      // Best-effort cleanup after a storage failure.
    }
    return fail("storage_error", error instanceof Error ? error.message : undefined);
  }
}

export async function getSpeechPackStatus(packId: string, store: SpeechPackStore): Promise<SpeechPackStatus> {
  const status = await store.getStatus(packId);
  return status ?? { packId, state: "not_installed", updatedAt: new Date(0).toISOString() };
}

export interface RemoveSpeechPackOptions {
  readonly store: SpeechPackStore;
  readonly now?: () => Date;
}

export async function removeSpeechPack(packId: string, options: RemoveSpeechPackOptions): Promise<SpeechPackStatus> {
  const now = options.now ?? (() => new Date());
  await options.store.removeBytes(packId);
  const status: SpeechPackStatus = { packId, state: "not_installed", updatedAt: now().toISOString() };
  await options.store.setStatus(status);
  return status;
}

/** Returns verified stored bytes only when the pack is installed and still matches its registered checksum. */
export async function readVerifiedSpeechPackBytes(
  pack: SpeechPack,
  store: SpeechPackStore,
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string } | undefined> {
  const status = await store.getStatus(pack.id);
  if (status?.state !== "installed") return undefined;
  const bytes = await store.readBytes(pack.id);
  if (!bytes || bytes.byteLength === 0) return undefined;
  const verified = verifySpeechPackBytes(pack, bytes);
  if (!verified.ok) return undefined;
  if (status.sha256 !== undefined && status.sha256 !== verified.sha256) return undefined;
  return { bytes, sha256: verified.sha256 };
}

/** Honest coverage: languages from packs that are actually installed and verified in local storage. */
export async function installedLanguageCoverage(
  manifest: readonly SpeechPack[] = SPEECH_PACKS,
  store: SpeechPackStore,
): Promise<readonly string[]> {
  const languages = new Set<string>();
  for (const pack of manifest) {
    const installed = await readVerifiedSpeechPackBytes(pack, store);
    if (!installed) continue;
    for (const language of pack.languages) languages.add(language);
  }
  return [...languages].sort();
}

/**
 * tinker/dataset.ts — Kiln dataset registry: ingest, scan, sealed split.
 *
 * `data add` copies a JSONL training file into a content-addressed store,
 * scans every row for secrets and PII, records the licence and provenance,
 * and refuses a dataset whose licence does not permit training.
 * `data seal` pins an eval file to the dataset and refuses when any eval row
 * appears in train — exact or after whitespace/case normalisation — or when
 * an eval id collides with a train id. Only a sealed dataset may be used by
 * the eval gate and policy mapping that follow.
 *
 * The store layout is:
 *   <store>/datasets/<name>/manifest.json
 *   <store>/datasets/<name>/train.jsonl
 *   <store>/datasets/<name>/eval.jsonl
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { canonicalizeJcs, sha256Hex } from "../safety/lokahi-crypto.js";
import { datasetLicencePermitted } from "./licence.js";

export const KILN_DATASET_SCHEMA_VERSION = "dirgha.kiln-dataset.v1" as const;

const DATASET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SPDX_ID_RE =
  /^(?:[A-Za-z0-9][A-Za-z0-9.+-]{0,63}|LicenseRef-[A-Za-z0-9.-]{1,64})$/;

export interface KilnDatasetFile {
  /** File name inside the dataset directory (`train.jsonl` / `eval.jsonl`). */
  path: string;
  sha256: string;
  bytes: number;
  rows: number;
}

export interface KilnDatasetScan {
  rows: number;
  secrets: { count: number; kinds: string[] };
  pii: { count: number; kinds: string[] };
  duplicates: number;
}

export interface KilnDatasetManifest {
  schemaVersion: typeof KILN_DATASET_SCHEMA_VERSION;
  name: string;
  licence: string;
  source: string;
  createdAt: string;
  train: KilnDatasetFile;
  trainScan: KilnDatasetScan;
  eval?: KilnDatasetFile;
  evalScan?: KilnDatasetScan;
  splitDigest?: string;
  sealedAt?: string;
}

export type KilnDatasetResult<T> =
  | ({ ok: true } & T)
  | { ok: false; reason: string; errors?: string[] };

const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["private_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/],
  ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ["api_key_sk", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];

const PII_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ["ssn", /\b\d{3}-\d{2}-\d{4}\b/],
];

export function datasetDir(storeDir: string, name: string): string {
  return resolve(storeDir, "datasets", name);
}

export function manifestPathFor(storeDir: string, name: string): string {
  return join(datasetDir(storeDir, name), "manifest.json");
}

export function isValidDatasetName(name: string): boolean {
  return DATASET_NAME_RE.test(name);
}

export function parseJsonlRows(text: string): KilnDatasetResult<{ rows: unknown[] }> {
  const lines = text.split(/\r?\n/);
  const rows: unknown[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, reason: "dataset_invalid_jsonl", errors: [`line ${index + 1}`] };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: "dataset_row_not_object", errors: [`line ${index + 1}`] };
    }
    rows.push(parsed);
  }
  if (rows.length === 0) return { ok: false, reason: "dataset_empty" };
  return { ok: true, rows };
}

/** The textual content of a row: the unit scanning and leakage work on. */
export function rowText(row: unknown): string {
  if (typeof row === "object" && row !== null && !Array.isArray(row)) {
    const record = row as Record<string, unknown>;
    if (Array.isArray(record.messages)) {
      return record.messages
        .map((message) => {
          if (typeof message === "object" && message !== null) {
            const content = (message as Record<string, unknown>).content;
            return typeof content === "string" ? content : canonicalizeJcs(content);
          }
          return String(message);
        })
        .join("\n");
    }
    if (typeof record.text === "string") return record.text;
    if (typeof record.input === "string") return record.input;
  }
  return canonicalizeJcs(row);
}

export function normalizeRowText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function rowDigest(text: string): string {
  return createHash("sha256").update(normalizeRowText(text)).digest("hex");
}

export function scanRows(rows: readonly unknown[]): KilnDatasetScan {
  const secretKinds = new Set<string>();
  const piiKinds = new Set<string>();
  let secretRows = 0;
  let piiRows = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    const text = rowText(row);
    let hasSecret = false;
    let hasPii = false;
    for (const [kind, pattern] of SECRET_PATTERNS) {
      if (pattern.test(text)) {
        hasSecret = true;
        secretKinds.add(kind);
      }
    }
    for (const [kind, pattern] of PII_PATTERNS) {
      if (pattern.test(text)) {
        hasPii = true;
        piiKinds.add(kind);
      }
    }
    if (hasSecret) secretRows += 1;
    if (hasPii) piiRows += 1;
    const digest = rowDigest(text);
    if (seen.has(digest)) duplicates += 1;
    else seen.add(digest);
  }
  return {
    rows: rows.length,
    secrets: { count: secretRows, kinds: [...secretKinds].sort() },
    pii: { count: piiRows, kinds: [...piiKinds].sort() },
    duplicates,
  };
}

function sha256File(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function addDataset(input: {
  path: string;
  name: string;
  licence: string;
  source: string;
  storeDir: string;
  now?: Date;
}): KilnDatasetResult<{ manifest: KilnDatasetManifest; manifestPath: string; trainPath: string }> {
  if (!isValidDatasetName(input.name)) {
    return { ok: false, reason: "dataset_name_invalid" };
  }
  if (!SPDX_ID_RE.test(input.licence)) {
    return { ok: false, reason: "dataset_licence_invalid" };
  }
  if (!datasetLicencePermitted(input.licence)) {
    return { ok: false, reason: `dataset_licence_not_permitted:${input.licence}` };
  }
  if (input.source.trim().length === 0) {
    return { ok: false, reason: "dataset_source_missing" };
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(input.path);
  } catch (error) {
    return { ok: false, reason: `dataset_unreadable:${(error as Error).message}` };
  }
  const parsed = parseJsonlRows(bytes.toString("utf8"));
  if (!parsed.ok) return parsed;
  const scan = scanRows(parsed.rows);
  if (scan.secrets.count > 0) {
    return {
      ok: false,
      reason: "scan_secrets_found",
      errors: scan.secrets.kinds.map((kind) => `secret:${kind}`),
    };
  }
  const dir = datasetDir(input.storeDir, input.name);
  mkdirSync(dir, { recursive: true });
  const trainPath = join(dir, "train.jsonl");
  writeFileSync(trainPath, bytes);
  const manifest: KilnDatasetManifest = {
    schemaVersion: KILN_DATASET_SCHEMA_VERSION,
    name: input.name,
    licence: input.licence,
    source: input.source.trim(),
    createdAt: (input.now ?? new Date()).toISOString(),
    train: {
      path: "train.jsonl",
      sha256: sha256File(bytes),
      bytes: bytes.length,
      rows: parsed.rows.length,
    },
    trainScan: scan,
  };
  const manifestPath = manifestPathFor(input.storeDir, input.name);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ok: true, manifest, manifestPath, trainPath };
}

export interface KilnLeakageReport {
  evalRows: number;
  trainRows: number;
  exactOverlap: number;
  idOverlap: number;
  sample: Array<{ trainRow: number; evalRow: number; by: "content" | "id" }>;
}

/**
 * Check an eval split against the train split. A row that appears in both —
 * after normalisation — or an eval id that already exists in train is a
 * leakage finding. The first few findings are returned for the operator.
 */
export function checkLeakage(
  trainRows: readonly unknown[],
  evalRows: readonly unknown[],
): KilnLeakageReport {
  const trainDigests = new Map<string, number>();
  const trainIds = new Map<string, number>();
  trainRows.forEach((row, index) => {
    const digest = rowDigest(rowText(row));
    if (!trainDigests.has(digest)) trainDigests.set(digest, index + 1);
    if (typeof row === "object" && row !== null && !Array.isArray(row)) {
      const id = (row as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0 && !trainIds.has(id)) {
        trainIds.set(id, index + 1);
      }
    }
  });
  let exactOverlap = 0;
  let idOverlap = 0;
  const sample: KilnLeakageReport["sample"] = [];
  evalRows.forEach((row, index) => {
    const evalRow = index + 1;
    const digest = rowDigest(rowText(row));
    const trainRow = trainDigests.get(digest);
    if (trainRow !== undefined) {
      exactOverlap += 1;
      if (sample.length < 5) sample.push({ trainRow, evalRow, by: "content" });
    }
    if (typeof row === "object" && row !== null && !Array.isArray(row)) {
      const id = (row as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) {
        const idRow = trainIds.get(id);
        if (idRow !== undefined) {
          idOverlap += 1;
          if (sample.length < 5) sample.push({ trainRow: idRow, evalRow, by: "id" });
        }
      }
    }
  });
  return { evalRows: evalRows.length, trainRows: trainRows.length, exactOverlap, idOverlap, sample };
}

export function readDatasetManifest(storeDir: string, name: string): KilnDatasetResult<{ manifest: KilnDatasetManifest }> {
  if (!isValidDatasetName(name)) return { ok: false, reason: "dataset_name_invalid" };
  return readDatasetManifestFile(manifestPathFor(storeDir, name));
}

export function readDatasetManifestFile(
  path: string,
): KilnDatasetResult<{ manifest: KilnDatasetManifest }> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { ok: false, reason: `dataset_manifest_unreadable:${(error as Error).message}` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "dataset_manifest_invalid" };
  }
  const manifest = raw as KilnDatasetManifest;
  if (manifest.schemaVersion !== KILN_DATASET_SCHEMA_VERSION) {
    return { ok: false, reason: "dataset_manifest_schema_unsupported" };
  }
  if (
    typeof manifest.name !== "string" ||
    typeof manifest.licence !== "string" ||
    typeof manifest.source !== "string" ||
    typeof manifest.train?.sha256 !== "string"
  ) {
    return { ok: false, reason: "dataset_manifest_invalid" };
  }
  return { ok: true, manifest };
}

/**
 * Verify that the files on disk still hash to the manifest's pinned digests.
 * Called before a sealed dataset is used by eval or policy mapping.
 */
export function verifyDatasetFiles(
  storeDir: string,
  manifest: KilnDatasetManifest,
): KilnDatasetResult<{ trainText: string; evalText?: string }> {
  const dir = datasetDir(storeDir, manifest.name);
  let trainBytes: Buffer;
  try {
    trainBytes = readFileSync(join(dir, manifest.train.path));
  } catch (error) {
    return { ok: false, reason: `dataset_train_missing:${(error as Error).message}` };
  }
  if (sha256File(trainBytes) !== manifest.train.sha256) {
    return { ok: false, reason: "dataset_tampered:train" };
  }
  if (!manifest.eval) {
    return { ok: true, trainText: trainBytes.toString("utf8") };
  }
  let evalBytes: Buffer;
  try {
    evalBytes = readFileSync(join(dir, manifest.eval.path));
  } catch (error) {
    return { ok: false, reason: `dataset_eval_missing:${(error as Error).message}` };
  }
  if (sha256File(evalBytes) !== manifest.eval.sha256) {
    return { ok: false, reason: "dataset_tampered:eval" };
  }
  return { ok: true, trainText: trainBytes.toString("utf8"), evalText: evalBytes.toString("utf8") };
}

/**
 * Pin the eval split: validates the file, re-checks the licence and the
 * train file digest, refuses any eval/train overlap, then writes the sealed
 * split digest into the manifest.
 */
export function sealDataset(input: {
  name: string;
  evalPath: string;
  storeDir: string;
  now?: Date;
}): KilnDatasetResult<{ manifest: KilnDatasetManifest; manifestPath: string; leakage: KilnLeakageReport }> {
  const loaded = readDatasetManifest(input.storeDir, input.name);
  if (!loaded.ok) return loaded;
  const manifest = loaded.manifest;
  if (!datasetLicencePermitted(manifest.licence)) {
    return { ok: false, reason: `dataset_licence_not_permitted:${manifest.licence}` };
  }
  const files = verifyDatasetFiles(input.storeDir, manifest);
  if (!files.ok) return files;
  const trainParsed = parseJsonlRows(files.trainText);
  if (!trainParsed.ok) return trainParsed;

  let evalBytes: Buffer;
  try {
    evalBytes = readFileSync(input.evalPath);
  } catch (error) {
    return { ok: false, reason: `dataset_eval_unreadable:${(error as Error).message}` };
  }
  const evalParsed = parseJsonlRows(evalBytes.toString("utf8"));
  if (!evalParsed.ok) {
    return {
      ok: false,
      reason: evalParsed.reason === "dataset_empty" ? "dataset_eval_empty" : evalParsed.reason,
      errors: evalParsed.errors,
    };
  }
  const evalScan = scanRows(evalParsed.rows);
  if (evalScan.secrets.count > 0) {
    return {
      ok: false,
      reason: "scan_secrets_found",
      errors: evalScan.secrets.kinds.map((kind) => `eval_secret:${kind}`),
    };
  }
  const leakage = checkLeakage(trainParsed.rows, evalParsed.rows);
  if (leakage.exactOverlap > 0 || leakage.idOverlap > 0) {
    return {
      ok: false,
      reason: "leakage:eval_in_train",
      errors: [
        `exact_overlap:${leakage.exactOverlap}`,
        `id_overlap:${leakage.idOverlap}`,
      ],
    };
  }
  const dir = datasetDir(input.storeDir, input.name);
  const evalFile = "eval.jsonl";
  writeFileSync(join(dir, evalFile), evalBytes);
  const evalBlock: KilnDatasetFile = {
    path: evalFile,
    sha256: sha256File(evalBytes),
    bytes: evalBytes.length,
    rows: evalParsed.rows.length,
  };
  const splitDigest = `sha256:${sha256Hex(
    canonicalizeJcs({
      train: manifest.train.sha256,
      eval: evalBlock.sha256,
      trainRows: manifest.train.rows,
      evalRows: evalBlock.rows,
    }),
  )}`;
  const sealedAt = (input.now ?? new Date()).toISOString();
  const sealed: KilnDatasetManifest = {
    ...manifest,
    eval: evalBlock,
    evalScan,
    splitDigest,
    sealedAt,
  };
  const manifestPath = manifestPathFor(input.storeDir, input.name);
  writeFileSync(manifestPath, `${JSON.stringify(sealed, null, 2)}\n`);
  return { ok: true, manifest: sealed, manifestPath, leakage };
}

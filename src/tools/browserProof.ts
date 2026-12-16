/**
 * Browser proof manifests.
 *
 * A proof is a small JSON record that a headless browser action actually
 * happened: which session ran it, what it did, which page it saw, and which
 * screenshot file proves it. The manifest lives in
 * `~/.dirgha/browser-proof/<id>.json`; screenshots stay on disk in
 * `~/.dirgha/screenshots/` and only the basename is stored, so a manifest
 * can never point at an arbitrary path.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export interface BrowserProofManifest {
  id: string;
  sessionId: string;
  action: string;
  url: string;
  title: string;
  /** Basename of the screenshot file, or "" when no screenshot was taken. */
  path: string;
  createdAt: string;
  contentPreview?: string;
}

export interface CreateBrowserProofInput {
  sessionId: string;
  action: string;
  url?: string;
  title?: string;
  /** Full screenshot path or bare basename; only the basename is stored. */
  path?: string;
  contentPreview?: string;
}

/** Injectable directories (tests) — otherwise the real ~/.dirgha layout. */
export interface BrowserProofDirs {
  proofDir?: string;
  screenshotDir?: string;
  /** Deterministic clock/id for tests. */
  now?: string;
  id?: string;
}

export const DEFAULT_PROOF_LIMIT = 20;
const MAX_CONTENT_PREVIEW_CHARS = 1_000;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function proofDir(dirs: BrowserProofDirs = {}): string {
  return dirs.proofDir ?? join(homedir(), ".dirgha", "browser-proof");
}

export function screenshotDir(dirs: BrowserProofDirs = {}): string {
  return dirs.screenshotDir ?? join(homedir(), ".dirgha", "screenshots");
}

export function isSafeProofId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    SAFE_ID_PATTERN.test(id) &&
    id !== "." &&
    id !== ".." &&
    !id.includes("\0")
  );
}

/** True for "" or a bare filename with no separators or traversal. */
export function isProofBasename(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (value === "" ||
      (value !== "." &&
        value !== ".." &&
        !value.includes("/") &&
        !value.includes("\\") &&
        !value.includes("\0")))
  );
}

/**
 * Reduce a screenshot path to the basename to store. Accepts a bare basename
 * or an absolute/relative path inside the screenshots directory; anything
 * that escapes that directory (or traverses with "..") is rejected.
 */
export function proofScreenshotBasename(
  rawPath: string | undefined,
  dirs: BrowserProofDirs = {},
): string {
  if (rawPath === undefined) return "";
  if (typeof rawPath !== "string") {
    throw new Error("browser proof path must be a string");
  }
  const trimmed = rawPath.trim();
  if (trimmed === "") return "";
  if (trimmed.includes("\0")) {
    throw new Error("browser proof path contains a NUL byte");
  }
  const segments = trimmed.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.includes("..")) {
    throw new Error("browser proof path traversal is not allowed");
  }
  const hasSeparator = trimmed.includes("/") || trimmed.includes("\\");
  if (!hasSeparator && !isAbsolute(trimmed)) {
    if (trimmed === ".") throw new Error("invalid browser proof path");
    return trimmed;
  }
  const shots = resolve(screenshotDir(dirs));
  const resolved = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(shots, trimmed);
  const rel = relative(shots, resolved);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    rel.includes(sep) ||
    rel.includes("/")
  ) {
    throw new Error("browser proof path must be inside the screenshots directory");
  }
  return rel;
}

export function createBrowserProof(
  input: CreateBrowserProofInput,
  dirs: BrowserProofDirs = {},
): BrowserProofManifest {
  if (typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
    throw new Error("browser proof sessionId is required");
  }
  if (typeof input.action !== "string" || input.action.trim() === "") {
    throw new Error("browser proof action is required");
  }
  const id = dirs.id ?? randomUUID();
  if (!isSafeProofId(id)) {
    throw new Error("invalid browser proof id");
  }
  const createdAt = dirs.now ?? new Date().toISOString();
  if (
    typeof createdAt !== "string" ||
    createdAt === "" ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    throw new Error("invalid browser proof createdAt");
  }
  const manifest: BrowserProofManifest = {
    id,
    sessionId: input.sessionId,
    action: input.action,
    url: input.url ?? "",
    title: input.title ?? "",
    path: proofScreenshotBasename(input.path, dirs),
    createdAt,
  };
  if (input.contentPreview !== undefined) {
    if (typeof input.contentPreview !== "string") {
      throw new Error("browser proof contentPreview must be a string");
    }
    manifest.contentPreview = input.contentPreview.slice(
      0,
      MAX_CONTENT_PREVIEW_CHARS,
    );
  }
  const validated = validateBrowserProof(manifest);
  if (!validated) {
    throw new Error("invalid browser proof manifest");
  }
  return validated;
}

/** Parse and validate an untrusted manifest object; null when corrupt. */
export function validateBrowserProof(
  value: unknown,
): BrowserProofManifest | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (!isSafeProofId(record.id)) return null;
  if (typeof record.sessionId !== "string" || record.sessionId.trim() === "") {
    return null;
  }
  if (typeof record.action !== "string" || record.action.trim() === "") {
    return null;
  }
  if (typeof record.url !== "string") return null;
  if (typeof record.title !== "string") return null;
  if (!isProofBasename(record.path)) return null;
  if (
    typeof record.createdAt !== "string" ||
    record.createdAt === "" ||
    Number.isNaN(Date.parse(record.createdAt))
  ) {
    return null;
  }
  if (
    record.contentPreview !== undefined &&
    typeof record.contentPreview !== "string"
  ) {
    return null;
  }
  const manifest: BrowserProofManifest = {
    id: record.id,
    sessionId: record.sessionId,
    action: record.action,
    url: record.url,
    title: record.title,
    path: record.path,
    createdAt: record.createdAt,
  };
  if (record.contentPreview !== undefined) {
    manifest.contentPreview = record.contentPreview;
  }
  return manifest;
}

/**
 * Absolute screenshot path for a manifest, or null when it has no
 * screenshot or the stored basename would escape the screenshots directory.
 */
export function screenshotPathFor(
  manifest: BrowserProofManifest,
  dirs: BrowserProofDirs = {},
): string | null {
  if (!isProofBasename(manifest.path) || manifest.path === "") return null;
  const shots = resolve(screenshotDir(dirs));
  const resolved = resolve(shots, manifest.path);
  if (relative(shots, resolved).includes(sep)) return null;
  return resolved;
}

export async function writeBrowserProof(
  manifest: BrowserProofManifest,
  dirs: BrowserProofDirs = {},
): Promise<BrowserProofManifest> {
  const validated = validateBrowserProof(manifest);
  if (!validated) {
    throw new Error("invalid browser proof manifest");
  }
  const dir = proofDir(dirs);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${validated.id}.json`),
    `${JSON.stringify(validated, null, 2)}\n`,
    "utf8",
  );
  return validated;
}

/** Create a manifest from browser output and persist it. */
export async function recordBrowserProof(
  input: CreateBrowserProofInput,
  dirs: BrowserProofDirs = {},
): Promise<BrowserProofManifest> {
  return writeBrowserProof(createBrowserProof(input, dirs), dirs);
}

export async function readBrowserProof(
  id: string,
  dirs: BrowserProofDirs = {},
): Promise<BrowserProofManifest | null> {
  if (!isSafeProofId(id)) return null;
  let parsed: unknown;
  try {
    const text = await readFile(join(proofDir(dirs), `${id}.json`), "utf8");
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const manifest = validateBrowserProof(parsed);
  if (!manifest || manifest.id !== id) return null;
  return manifest;
}

/** Newest first; corrupt files are skipped, never thrown. */
export async function listBrowserProofs(
  dirs: BrowserProofDirs = {},
  limit = DEFAULT_PROOF_LIMIT,
): Promise<BrowserProofManifest[]> {
  const dir = proofDir(dirs);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const manifests: BrowserProofManifest[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const base = name.slice(0, -".json".length);
    const manifest = await readBrowserProof(base, dirs);
    if (manifest) manifests.push(manifest);
  }
  manifests.sort((a, b) => {
    const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (byTime !== 0) return byTime;
    return b.id.localeCompare(a.id);
  });
  const count = Math.max(0, Math.floor(limit));
  return manifests.slice(0, count);
}

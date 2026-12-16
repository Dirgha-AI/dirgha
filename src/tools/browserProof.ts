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

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type BrowserRecordingActionName =
  | "goto"
  | "click"
  | "screenshot"
  | "content"
  | "close";

/**
 * One redacted browser action in a recording.
 *
 * Records never carry page content, cookies, auth headers, or full HTML:
 * `content` actions store only `contentLength` + `contentHash`, URLs are
 * stored without query string / fragment / userinfo, and selectors that look
 * secret-bearing are replaced with `"[redacted]"`.
 */
export interface BrowserActionRecord {
  seq: number;
  action: BrowserRecordingActionName;
  url?: string;
  selector?: string;
  at: string;
  contentLength?: number;
  contentHash?: string;
}

/** In-memory (or persisted) recording: an id plus its action sequence. */
export interface BrowserRecording {
  recordingId: string;
  actions: BrowserActionRecord[];
}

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
  /** Optional recording the proof belongs to (recording schema v1). */
  recordingId?: string;
  /** Recording schema version; present when `actions` is present. */
  recordingVersion?: string;
  /** Optional redacted action sequence snapshot (capped, see MAX). */
  actions?: BrowserActionRecord[];
}

export interface CreateBrowserProofInput {
  sessionId: string;
  action: string;
  url?: string;
  title?: string;
  /** Full screenshot path or bare basename; only the basename is stored. */
  path?: string;
  contentPreview?: string;
  recordingId?: string;
  recordingVersion?: string;
  actions?: BrowserActionRecord[];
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

/** Version of the recording schema (`actions` + `recordingId`). */
export const RECORDING_SCHEMA_VERSION = "browser-recording/1";
/** Maximum number of action records kept in one recording/manifest. */
export const MAX_RECORDING_ACTIONS = 200;

export const REDACTED_RECORDING_FIELD = "[redacted]";

const ALLOWED_RECORDING_ACTIONS: ReadonlySet<string> = new Set([
  "goto",
  "click",
  "screenshot",
  "content",
  "close",
]);
const ACTION_RECORD_KEYS: ReadonlySet<string> = new Set([
  "seq",
  "action",
  "url",
  "selector",
  "at",
  "contentLength",
  "contentHash",
]);
/** Keys that must never appear inside an action record. */
const FORBIDDEN_ACTION_RECORD_KEYS: ReadonlySet<string> = new Set([
  "body",
  "html",
  "text",
  "content",
  "contentPreview",
  "cookies",
  "cookie",
  "headers",
  "authorization",
  "auth",
]);

const SECRET_KEYWORD_PATTERN =
  /(^|[^a-z0-9])(password|passwd|pwd|secret|token|api[-_ ]?key|apikey|authorization|auth|cookie|session|sessionid|credential|bearer|private[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|secret[-_ ]?key)([^a-z0-9]|$)/i;
const BEARER_PATTERN = /\bbearer\s+\S+/i;
const API_KEY_PATTERN = /\b(?:sk|pk|rk|ghp|gho)-[A-Za-z0-9_-]{8,}\b/i;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?/;

const MAX_SELECTOR_CHARS = 500;

/**
 * True when free text looks like it carries a secret: it mentions a
 * secret keyword, a Bearer/API-key/JWT-shaped token, or a `key=value`
 * assignment whose key looks secret. Conservative by design — a selector
 * such as `input[type='password']` is treated as secret-bearing and will
 * be redacted rather than persisted.
 */
export function isSecretLikeText(value: string): boolean {
  if (typeof value !== "string" || value === "") return false;
  if (SECRET_KEYWORD_PATTERN.test(value)) return true;
  if (BEARER_PATTERN.test(value)) return true;
  if (API_KEY_PATTERN.test(value)) return true;
  if (JWT_PATTERN.test(value)) return true;
  const assignment = value.match(/([a-z0-9_-]+)\s*=\s*\S+/i);
  if (assignment && SECRET_KEYWORD_PATTERN.test(assignment[1])) return true;
  return false;
}

/** True when a URL carries secret-bearing query params (token=, password=…). */
function urlHasSecretQuery(url: URL): boolean {
  for (const [key, value] of url.searchParams) {
    if (isSecretLikeText(`${key}`) || isSecretLikeText(`${key}=${value}`)) {
      return true;
    }
    if (SECRET_KEYWORD_PATTERN.test(key)) return true;
  }
  return false;
}

/**
 * Redact a URL for recording: origin + path only. Query string, fragment
 * and userinfo (user:pass@) are dropped; non-http(s) or unparsable URLs
 * are dropped (undefined) rather than stored raw.
 */
export function redactUrlForRecording(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  parsed.search = "";
  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

/**
 * Redact a selector for recording. Secret-looking selectors become
 * `"[redacted]"`; everything else is trimmed and length-bounded.
 */
export function redactSelectorForRecording(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (isSecretLikeText(trimmed)) return REDACTED_RECORDING_FIELD;
  return trimmed.slice(0, MAX_SELECTOR_CHARS);
}

/** Length + SHA-256 hex digest for `content` records (never the body). */
export function contentLengthAndHash(content: string): {
  contentLength: number;
  contentHash: string;
} {
  return {
    contentLength: content.length,
    contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
  };
}

/** Create an empty recording. Defaults to a random UUID recording id. */
export function createBrowserRecording(
  recordingId?: string,
): BrowserRecording {
  const id = recordingId ?? randomUUID();
  if (!isSafeProofId(id)) {
    throw new Error("invalid browser recording id");
  }
  return { recordingId: id, actions: [] };
}

export interface AppendActionInput {
  action: BrowserRecordingActionName;
  url?: string;
  selector?: string;
  at?: string;
  /** Raw page content to hash (only length/hash are stored). */
  content?: string;
  contentLength?: number;
  contentHash?: string;
}

/**
 * Append a redacted record to a recording (mutates `recording`, returns the
 * record). Returns null once the cap (200) is reached or the action name is
 * not allowed — callers treat this as "record dropped", never an error.
 */
export function appendRecordingAction(
  recording: BrowserRecording,
  input: AppendActionInput,
): BrowserActionRecord | null {
  if (!recording || !Array.isArray(recording.actions)) return null;
  if (!ALLOWED_RECORDING_ACTIONS.has(input.action)) return null;
  if (recording.actions.length >= MAX_RECORDING_ACTIONS) return null;
  const at = input.at ?? new Date().toISOString();
  if (
    typeof at !== "string" ||
    at === "" ||
    Number.isNaN(Date.parse(at))
  ) {
    return null;
  }
  const record: BrowserActionRecord = {
    seq: recording.actions.length + 1,
    action: input.action,
    at,
  };
  const url = redactUrlForRecording(input.url);
  if (url !== undefined) record.url = url;
  const selector = redactSelectorForRecording(input.selector);
  if (selector !== undefined) record.selector = selector;
  let contentLength = input.contentLength;
  let contentHash = input.contentHash;
  if (typeof input.content === "string") {
    const shape = contentLengthAndHash(input.content);
    contentLength = shape.contentLength;
    contentHash = shape.contentHash;
  }
  if (contentLength !== undefined && contentHash !== undefined) {
    record.contentLength = contentLength;
    record.contentHash = contentHash;
  }
  recording.actions.push(record);
  return record;
}

/**
 * Defensive re-redaction for actions handed to `createBrowserProof` — even
 * if a caller passes secret-bearing URLs/selectors, only redacted records
 * reach the manifest, and body-like keys are dropped.
 */
function sanitizeActionsForProof(
  actions: BrowserActionRecord[],
): BrowserActionRecord[] {
  return actions.map((raw, index) => {
    const safe: BrowserActionRecord = {
      seq: index + 1,
      action: raw.action,
      at: raw.at,
    };
    const url = redactUrlForRecording(
      typeof raw.url === "string" ? raw.url : undefined,
    );
    if (url !== undefined) safe.url = url;
    const selector = redactSelectorForRecording(
      typeof raw.selector === "string" ? raw.selector : undefined,
    );
    if (selector !== undefined) safe.selector = selector;
    if (
      typeof raw.contentLength === "number" &&
      typeof raw.contentHash === "string"
    ) {
      safe.contentLength = raw.contentLength;
      safe.contentHash = raw.contentHash;
    }
    return safe;
  });
}

function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !Number.isNaN(Date.parse(value))
  );
}

/** Parse and validate one action record; null when corrupt/tampered. */
export function validateActionRecord(
  value: unknown,
): BrowserActionRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_ACTION_RECORD_KEYS.has(key.toLowerCase())) return null;
    if (!ACTION_RECORD_KEYS.has(key)) return null;
  }
  if (
    typeof record.seq !== "number" ||
    !Number.isInteger(record.seq) ||
    record.seq < 1
  ) {
    return null;
  }
  if (
    typeof record.action !== "string" ||
    !ALLOWED_RECORDING_ACTIONS.has(record.action)
  ) {
    return null;
  }
  if (!isValidIsoTimestamp(record.at)) return null;
  if (record.url !== undefined) {
    if (typeof record.url !== "string" || record.url === "") return null;
    let parsed: URL;
    try {
      parsed = new URL(record.url);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") return null;
  }
  if (
    record.selector !== undefined &&
    (typeof record.selector !== "string" || record.selector === "")
  ) {
    return null;
  }
  if (record.contentLength !== undefined) {
    if (
      typeof record.contentLength !== "number" ||
      !Number.isInteger(record.contentLength) ||
      record.contentLength < 0
    ) {
      return null;
    }
    if (typeof record.contentHash !== "string") return null;
  }
  if (record.contentHash !== undefined) {
    if (
      typeof record.contentLength !== "number" ||
      typeof record.contentHash !== "string" ||
      !/^[0-9a-f]{64}$/i.test(record.contentHash)
    ) {
      return null;
    }
  }
  const parsed: BrowserActionRecord = {
    seq: record.seq,
    action: record.action as BrowserRecordingActionName,
    at: record.at,
  };
  if (record.url !== undefined) parsed.url = record.url;
  if (record.selector !== undefined) parsed.selector = record.selector;
  if (record.contentLength !== undefined) {
    parsed.contentLength = record.contentLength;
    parsed.contentHash = record.contentHash as string;
  }
  return parsed;
}

/** Validate an actions array; null when corrupt (bad shape, seq, cap). */
export function validateActionRecords(
  value: unknown,
): BrowserActionRecord[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  if (value.length > MAX_RECORDING_ACTIONS) return null;
  const records: BrowserActionRecord[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const record = validateActionRecord(value[i]);
    if (record === null) return null;
    if (record.seq !== i + 1) return null;
    records.push(record);
  }
  return records;
}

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
  if (input.recordingId !== undefined) {
    if (typeof input.recordingId !== "string" || !isSafeProofId(input.recordingId)) {
      throw new Error("invalid browser recording id");
    }
    manifest.recordingId = input.recordingId;
  }
  if (input.actions !== undefined) {
    if (!Array.isArray(input.actions)) {
      throw new Error("browser proof actions must be an array");
    }
    if (input.actions.length > MAX_RECORDING_ACTIONS) {
      throw new Error(
        `browser proof actions exceed the ${MAX_RECORDING_ACTIONS}-action cap`,
      );
    }
    if (manifest.recordingId === undefined) {
      manifest.recordingId = randomUUID();
    }
    manifest.actions = sanitizeActionsForProof(input.actions);
    manifest.recordingVersion =
      input.recordingVersion ?? RECORDING_SCHEMA_VERSION;
  } else if (input.recordingVersion !== undefined) {
    if (typeof input.recordingVersion !== "string") {
      throw new Error("invalid browser recording version");
    }
    manifest.recordingVersion = input.recordingVersion;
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
  if (
    record.recordingId !== undefined &&
    !isSafeProofId(record.recordingId)
  ) {
    return null;
  }
  if (
    record.recordingVersion !== undefined &&
    (typeof record.recordingVersion !== "string" ||
      record.recordingVersion === "")
  ) {
    return null;
  }
  // Backward compatibility: old manifests have no recording fields at all.
  // New manifests may carry a fully-validated action sequence.
  const actions = validateActionRecords(record.actions);
  if (actions === null) return null;
  // A manifest with actions must name its recording and schema version.
  if (
    actions !== undefined &&
    (!isSafeProofId(record.recordingId) ||
      record.recordingVersion !== RECORDING_SCHEMA_VERSION)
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
  if (record.recordingId !== undefined) {
    manifest.recordingId = record.recordingId;
  }
  if (record.recordingVersion !== undefined) {
    manifest.recordingVersion = record.recordingVersion;
  }
  if (actions !== undefined) {
    manifest.actions = actions;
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

// ---------------------------------------------------------------------------
// Pure replay validation (no execution, no network, no filesystem).
//
// A replay validator answers: "could this recorded sequence be a faithful,
// redacted transcript of browser actions?" It never replays actions, never
// touches Playwright, and never navigates anywhere. See docs/browser-recording.md.
// ---------------------------------------------------------------------------

export interface ReplayResult {
  ok: boolean;
  digest: string;
  errors: string[];
}

function canonicalActionJson(action: BrowserActionRecord): string {
  const obj: Record<string, unknown> = {
    action: action.action,
    at: action.at,
    seq: action.seq,
  };
  if (action.contentHash !== undefined) obj.contentHash = action.contentHash;
  if (action.contentLength !== undefined) {
    obj.contentLength = action.contentLength;
  }
  if (action.selector !== undefined) obj.selector = action.selector;
  if (action.url !== undefined) obj.url = action.url;
  // Keys are inserted in sorted order; JSON.stringify preserves insertion order.
  return JSON.stringify(obj);
}

/**
 * Deterministic SHA-256 digest (hex) over the canonical recording JSON.
 * Two identical recordings produce identical digests, regardless of key
 * order in the source objects.
 */
export function computeRecordingDigest(
  recording: { recordingId: string; actions: BrowserActionRecord[] },
): string {
  const canonical = `{"actions":[${recording.actions
    .map(canonicalActionJson)
    .join(",")}],"recordingId":${JSON.stringify(recording.recordingId)},"recordingVersion":${JSON.stringify(RECORDING_SCHEMA_VERSION)}}`;
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Validate a recording (or a proof manifest carrying one) for replay.
 * Checks: seq continuity, allowed actions, http(s) URLs without userinfo
 * or secret-bearing query params, valid monotonic timestamps, content
 * records carry length/hash only, no body/secret-like fields, cap.
 * Pure — it never executes anything.
 */
export function validateRecordingReplay(input: unknown): ReplayResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      digest: createHash("sha256").update("invalid", "utf8").digest("hex"),
      errors: ["recording must be an object with recordingId and actions"],
    };
  }
  const record = input as Record<string, unknown>;
  const errors: string[] = [];

  if (!isSafeProofId(record.recordingId)) {
    errors.push("recordingId must be a safe id string");
  }
  if (
    record.recordingVersion !== undefined &&
    record.recordingVersion !== RECORDING_SCHEMA_VERSION
  ) {
    errors.push(
      `recordingVersion must be ${RECORDING_SCHEMA_VERSION} when present`,
    );
  }
  if (!Array.isArray(record.actions)) {
    errors.push("actions must be an array");
    return {
      ok: false,
      digest: computeRecordingDigest({
        recordingId: isSafeProofId(record.recordingId)
          ? record.recordingId
          : "",
        actions: [],
      }),
      errors,
    };
  }
  const rawActions = record.actions;
  if (rawActions.length > MAX_RECORDING_ACTIONS) {
    errors.push(
      `actions exceed the ${MAX_RECORDING_ACTIONS}-action cap`,
    );
  }

  const validActions: BrowserActionRecord[] = [];
  let previousAtMs = Number.NaN;
  for (let i = 0; i < rawActions.length; i += 1) {
    const raw = rawActions[i];
    const prefix = `action[${i}]`;
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw)
    ) {
      errors.push(`${prefix}: must be an object`);
      continue;
    }
    const action = raw as Record<string, unknown>;
    for (const key of Object.keys(action)) {
      if (FORBIDDEN_ACTION_RECORD_KEYS.has(key.toLowerCase())) {
        errors.push(`${prefix}: forbidden field '${key}'`);
      } else if (!ACTION_RECORD_KEYS.has(key)) {
        errors.push(`${prefix}: unknown field '${key}'`);
      }
    }
    const parsed = validateActionRecord(raw);
    if (parsed === null) {
      errors.push(`${prefix}: malformed action record`);
      continue;
    }
    if (parsed.seq !== i + 1) {
      errors.push(`${prefix}: seq ${parsed.seq} breaks continuity (expected ${i + 1})`);
    }
    if (!ALLOWED_RECORDING_ACTIONS.has(parsed.action)) {
      errors.push(`${prefix}: disallowed action '${parsed.action}'`);
    }
    // URL: must be http(s), no userinfo, no secret-bearing query.
    if (parsed.action === "goto" && parsed.url === undefined) {
      errors.push(`${prefix}: goto requires a url`);
    }
    if (parsed.url !== undefined) {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(parsed.url);
      } catch {
        errors.push(`${prefix}: url is not a valid URL`);
      }
      if (parsedUrl !== null) {
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          errors.push(`${prefix}: url must be http(s)`);
        }
        if (parsedUrl.username !== "" || parsedUrl.password !== "") {
          errors.push(`${prefix}: url must not carry userinfo`);
        }
        if (urlHasSecretQuery(parsedUrl)) {
          errors.push(`${prefix}: url carries a secret-like query param`);
        }
        if (isSecretLikeText(parsed.url)) {
          // Caller context: query already checked above; also flag token-shaped URLs.
          if (API_KEY_PATTERN.test(parsed.url) || JWT_PATTERN.test(parsed.url) || BEARER_PATTERN.test(parsed.url)) {
            errors.push(`${prefix}: url looks secret-bearing`);
          }
        }
      }
    }
    // Selector: redacted placeholder is fine; raw secret-bearing text is not.
    if (
      parsed.selector !== undefined &&
      parsed.selector !== REDACTED_RECORDING_FIELD &&
      isSecretLikeText(parsed.selector)
    ) {
      errors.push(`${prefix}: selector looks secret-bearing`);
    }
    // Any string field must not carry token-shaped secrets.
    for (const [key, value] of Object.entries(action)) {
      if (typeof value === "string" && key !== "contentHash") {
        if (
          BEARER_PATTERN.test(value) ||
          API_KEY_PATTERN.test(value) ||
          JWT_PATTERN.test(value)
        ) {
          errors.push(`${prefix}: field '${key}' looks secret-bearing`);
        }
      }
    }
    // Timestamps must be valid and monotonic.
    const atMs = Date.parse(parsed.at);
    if (!Number.isNaN(previousAtMs) && atMs < previousAtMs) {
      errors.push(`${prefix}: at is earlier than the previous action`);
    }
    previousAtMs = atMs;
    // Content records: length/hash only, and only on content actions.
    if (parsed.action === "content") {
      if (
        parsed.contentLength === undefined ||
        parsed.contentHash === undefined
      ) {
        errors.push(`${prefix}: content requires contentLength + contentHash`);
      }
    } else if (
      parsed.contentLength !== undefined ||
      parsed.contentHash !== undefined
    ) {
      errors.push(`${prefix}: contentLength/contentHash are only allowed on content actions`);
    }
    validActions.push(parsed);
  }

  const digest = computeRecordingDigest({
    recordingId: isSafeProofId(record.recordingId) ? record.recordingId : "",
    actions: validActions,
  });
  return { ok: errors.length === 0, digest, errors };
}

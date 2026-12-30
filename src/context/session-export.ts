/**
 * Session export matrix and share bundles.
 *
 * A "bundle" is a directory (or one share file) containing, per selected
 * session, the raw JSONL log plus a self-contained HTML transcript, and a
 * manifest that hashes every file and every canonical entry stream. The
 * JSONL is copied byte-for-byte so it stays lossless: parsing it through
 * `dirgha import-session` reproduces the same entries, which the
 * `entriesSha256` field lets a consumer assert.
 *
 * HTML is generated locally with no scripts, no external assets and full
 * escaping: transcripts contain hostile model/tool output.
 *
 * Sharing here means writing a local file. Upload/distribution is
 * owner-gated infrastructure and is deliberately not invented here.
 */

import { createHash } from "node:crypto";
import { formatKeptFrom } from './session.js';
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContentPart, Message } from "../kernel/types.js";
import {
  parseSessionEntries,
  type SessionEntry,
  type SessionStore,
} from "./session.js";
import {
  loadSessionForest,
  subtreeSessionIds,
  type SessionForest,
} from "./session-tree.js";

export function sha256(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/** Canonical per-session entry stream: one JSON.stringify per entry. */
export function canonicalEntries(entries: readonly SessionEntry[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n");
}

/** Fidelity hash: import of this stream must reproduce these entries. */
export function entriesSha256(entries: readonly SessionEntry[]): string {
  return sha256(canonicalEntries(entries));
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function prettyJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function renderPart(part: ContentPart): string {
  switch (part.type) {
    case "text":
      return `<pre class="text">${escapeHtml(part.text)}</pre>`;
    case "thinking":
      return `<details class="fold thinking"><summary>thinking</summary><pre>${escapeHtml(part.text)}</pre></details>`;
    case "tool_use":
      return `<details class="fold tool"><summary>tool call · ${escapeHtml(part.name)}</summary><pre>${escapeHtml(prettyJson(part.input))}</pre></details>`;
    case "tool_result":
      return `<details class="fold tool-result${part.isError ? " error" : ""}"><summary>tool result${part.isError ? " · error" : ""}</summary><pre>${escapeHtml(part.content)}</pre></details>`;
    default:
      return "";
  }
}

function renderMessage(message: Message): string {
  const role = message.role.replace(/[^a-z0-9_-]/gi, "") || "unknown";
  const name = message.name
    ? ` <span class="name">${escapeHtml(message.name)}</span>`
    : "";
  const body =
    typeof message.content === "string"
      ? `<pre class="text">${escapeHtml(message.content)}</pre>`
      : message.content.map(renderPart).join("\n");
  return [
    `<section class="entry message ${role}">`,
    `<header><span class="role">${escapeHtml(message.role)}</span>${name}</header>`,
    body,
    `</section>`,
  ].join("\n");
}

function renderEntry(entry: SessionEntry): string {
  switch (entry.type) {
    case "message":
      return renderMessage(entry.message);
    case "usage": {
      const u = entry.usage;
      return `<div class="entry meta"><span class="kind">usage</span> in=${escapeHtml(String(u.inputTokens))} out=${escapeHtml(String(u.outputTokens))} cached=${escapeHtml(String(u.cachedTokens))} cost=$${escapeHtml(u.costUsd.toFixed(6))}</div>`;
    }
    case "model_change":
      return `<div class="entry meta"><span class="kind">model</span> ${escapeHtml(entry.from)} → ${escapeHtml(entry.to)}</div>`;
    case "compaction":
      return `<details class="entry fold compaction"><summary>compaction · kept from ${escapeHtml(formatKeptFrom(entry.keptFrom, entry.ts))}</summary><pre>${escapeHtml(entry.summary)}</pre></details>`;
    case "branch":
      return `<div class="entry meta"><span class="kind">branch</span> ${escapeHtml(entry.name)} → parent ${escapeHtml(entry.parentId)}</div>`;
    case "title":
      return `<div class="entry meta"><span class="kind">title</span> ${escapeHtml(entry.title)}</div>`;
    case "system": {
      const data = entry.data === undefined ? "" : `\n${escapeHtml(prettyJson(entry.data))}`;
      return `<details class="entry fold system"><summary>system · ${escapeHtml(entry.event)}</summary><pre>${data.trim()}</pre></details>`;
    }
    default:
      return "";
  }
}

export interface SessionHtmlInput {
  id: string;
  title: string | null;
  parentId?: string | null;
  entries: readonly SessionEntry[];
  exportedAt?: string;
}

/** Self-contained, script-free, fully escaped monospace transcript. */
export function renderSessionHtml(input: SessionHtmlInput): string {
  const messageCount = input.entries.filter((e) => e.type === "message").length;
  const title = input.title ?? input.id;
  const headerBits = [
    `<span>id ${escapeHtml(input.id)}</span>`,
    input.parentId ? `<span>parent ${escapeHtml(input.parentId)}</span>` : "",
    input.exportedAt ? `<span>exported ${escapeHtml(input.exportedAt)}</span>` : "",
    `<span>${input.entries.length} entries · ${messageCount} messages</span>`,
  ].filter(Boolean);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="dirgha sessions export">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: #14110f; color: #e8e0d8;
  font: 13px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
header.page { border-bottom: 1px solid #3a332d; padding-bottom: 12px; margin-bottom: 18px; }
header.page h1 { font-size: 16px; margin: 0 0 6px; color: #f0e6da; }
header.page .sub { color: #a89a8a; display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; }
.entry { border-left: 2px solid #3a332d; padding: 8px 12px; margin: 10px 0; }
.entry header { display: flex; gap: 8px; align-items: baseline; margin-bottom: 4px; }
.entry .role { color: #c0a080; text-transform: uppercase; font-size: 11px; letter-spacing: .08em; }
.entry .name { color: #8a7a6a; font-size: 11px; }
.message.user { border-color: #7aa2f7; }
.message.assistant { border-color: #9ece6a; }
.message.tool { border-color: #e0af68; }
.message.system { border-color: #bb9af7; }
.meta { color: #a89a8a; border-color: #2a2521; }
.meta .kind { color: #c0a080; text-transform: uppercase; font-size: 11px; letter-spacing: .08em; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; }
details.fold > summary { cursor: pointer; color: #c0a080; }
details.fold > summary:hover { color: #f0e6da; }
details.tool > summary { color: #e0af68; }
details.tool-result > summary { color: #9ece6a; }
details.tool-result.error > summary { color: #f7768e; }
details.thinking > summary { color: #8a7a6a; }
</style>
</head>
<body>
<header class="page">
<h1>${escapeHtml(title)}</h1>
<div class="sub">${headerBits.join("")}</div>
</header>
<main>
${input.entries.map(renderEntry).join("\n")}
</main>
</body>
</html>
`;
}

export type SessionSelectionKind = "single" | "subtree" | "all";

export interface SessionSelection {
  kind: SessionSelectionKind;
  rootId?: string;
}

export interface BundleFileRecord {
  file: string;
  bytes: number;
  sha256: string;
}

export interface BundleSessionRecord {
  id: string;
  parentId: string | null;
  title: string | null;
  jsonl: BundleFileRecord & { entries: number };
  html: BundleFileRecord;
  /** sha256 of canonicalEntries(parsed JSONL). */
  entriesSha256: string;
}

export interface SessionBundleManifest {
  format: "dirgha-session-bundle";
  version: 1;
  createdAt: string;
  selection: { kind: SessionSelectionKind; rootId: string | null };
  fidelity: {
    entriesSha256: string;
    roundTrip: string;
  };
  sessions: BundleSessionRecord[];
}

export const BUNDLE_MANIFEST_FILE = "manifest.json";
export const SHARE_FORMAT = "dirgha-session-share";

export interface SessionShareBundle {
  format: typeof SHARE_FORMAT;
  version: 1;
  createdAt: string;
  manifest: SessionBundleManifest;
  /** File name -> exact file content referenced by the manifest. */
  files: Record<string, string>;
}

function fileBase(id: string): string {
  const safe = id
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .slice(0, 64) || "session";
  return `${safe}-${sha256(id).slice(0, 8)}`;
}

function selectIds(forest: SessionForest, selection: SessionSelection): string[] {
  if (selection.kind === "all") return forest.nodes.map((node) => node.id);
  const rootId = selection.rootId;
  if (!rootId) throw new Error("session selection requires an id");
  if (!forest.byId.has(rootId)) throw new Error(`Session "${rootId}" not found.`);
  return selection.kind === "single" ? [rootId] : subtreeSessionIds(forest, rootId);
}

interface BundleData {
  manifest: SessionBundleManifest;
  files: Map<string, string>;
}

async function buildBundleData(opts: {
  store: SessionStore;
  selection: SessionSelection;
  now: Date;
}): Promise<BundleData> {
  const forest = await loadSessionForest(opts.store);
  const ids = selectIds(forest, opts.selection);
  const createdAt = opts.now.toISOString();
  const files = new Map<string, string>();
  const sessions: BundleSessionRecord[] = [];

  for (const id of ids) {
    const node = forest.byId.get(id)!;
    const raw = await readFile(join(opts.store.directory, `${id}.jsonl`), "utf8");
    const entries = parseSessionEntries(raw);
    const base = fileBase(id);
    const jsonlFile = `${base}.jsonl`;
    const htmlFile = `${base}.html`;
    const html = renderSessionHtml({
      id,
      title: node.title,
      parentId: node.parentId,
      entries,
      exportedAt: createdAt,
    });

    files.set(jsonlFile, raw);
    files.set(htmlFile, html);
    sessions.push({
      id,
      parentId: node.parentId,
      title: node.title,
      jsonl: {
        file: jsonlFile,
        bytes: Buffer.byteLength(raw, "utf8"),
        sha256: sha256(raw),
        entries: entries.length,
      },
      html: {
        file: htmlFile,
        bytes: Buffer.byteLength(html, "utf8"),
        sha256: sha256(html),
      },
      entriesSha256: entriesSha256(entries),
    });
  }

  return {
    manifest: {
      format: "dirgha-session-bundle",
      version: 1,
      createdAt,
      selection: {
        kind: opts.selection.kind,
        rootId: opts.selection.rootId ?? null,
      },
      fidelity: {
        entriesSha256:
          "sha256 of canonical JSONL (one JSON.stringify per parsed entry, newline-joined)",
        roundTrip:
          "the exported JSONL, parsed through import-session, reproduces the same entries",
      },
      sessions,
    },
    files,
  };
}

export interface WriteSessionBundleOptions {
  store: SessionStore;
  selection: SessionSelection;
  outDir: string;
  now?: Date;
}

export interface WrittenSessionBundle {
  dir: string;
  manifestPath: string;
  manifest: SessionBundleManifest;
  files: string[];
}

/** Write a bundle directory (JSONL + HTML + manifest) for the selection. */
export async function writeSessionBundle(
  opts: WriteSessionBundleOptions,
): Promise<WrittenSessionBundle> {
  const data = await buildBundleData({
    store: opts.store,
    selection: opts.selection,
    now: opts.now ?? new Date(),
  });
  await mkdir(opts.outDir, { recursive: true });
  for (const [name, content] of data.files) {
    await writeFile(join(opts.outDir, name), content, "utf8");
  }
  const manifestPath = join(opts.outDir, BUNDLE_MANIFEST_FILE);
  await writeFile(
    manifestPath,
    `${JSON.stringify(data.manifest, null, 2)}\n`,
    "utf8",
  );
  return {
    dir: opts.outDir,
    manifestPath,
    manifest: data.manifest,
    files: [...data.files.keys()],
  };
}

export interface WriteShareBundleOptions {
  store: SessionStore;
  selection: SessionSelection;
  outFile: string;
  now?: Date;
}

export interface WrittenShareBundle {
  file: string;
  manifest: SessionBundleManifest;
  files: string[];
  bytes: number;
}

/** Write one shareable file: manifest + HTML + JSONL with hashes. */
export async function writeShareBundle(
  opts: WriteShareBundleOptions,
): Promise<WrittenShareBundle> {
  const data = await buildBundleData({
    store: opts.store,
    selection: opts.selection,
    now: opts.now ?? new Date(),
  });
  const payload: SessionShareBundle = {
    format: SHARE_FORMAT,
    version: 1,
    createdAt: data.manifest.createdAt,
    manifest: data.manifest,
    files: Object.fromEntries(data.files),
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  await writeFile(opts.outFile, text, "utf8");
  return {
    file: opts.outFile,
    manifest: data.manifest,
    files: [...data.files.keys()],
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

export interface BundleVerification {
  ok: boolean;
  errors: string[];
  manifest?: SessionBundleManifest;
}

function verifyManifest(
  manifest: SessionBundleManifest,
  files: ReadonlyMap<string, string | undefined>,
): string[] {
  const errors: string[] = [];
  if (manifest.format !== "dirgha-session-bundle") {
    errors.push(`unexpected manifest format: ${String(manifest.format)}`);
  }
  if (manifest.version !== 1) {
    errors.push(`unsupported manifest version: ${String(manifest.version)}`);
  }
  if (!Array.isArray(manifest.sessions) || manifest.sessions.length === 0) {
    errors.push("manifest lists no sessions");
    return errors;
  }
  for (const record of manifest.sessions) {
    const jsonl = files.get(record.jsonl.file);
    if (jsonl === undefined) {
      errors.push(`missing file: ${record.jsonl.file}`);
    } else {
      if (sha256(jsonl) !== record.jsonl.sha256) {
        errors.push(`sha256 mismatch: ${record.jsonl.file}`);
      }
      if (Buffer.byteLength(jsonl, "utf8") !== record.jsonl.bytes) {
        errors.push(`size mismatch: ${record.jsonl.file}`);
      }
      const entries = parseSessionEntries(jsonl);
      if (entries.length !== record.jsonl.entries) {
        errors.push(
          `entry count mismatch: ${record.jsonl.file} (manifest ${record.jsonl.entries}, file ${entries.length})`,
        );
      }
      if (entriesSha256(entries) !== record.entriesSha256) {
        errors.push(`entries sha256 mismatch: ${record.id}`);
      }
    }
    const html = files.get(record.html.file);
    if (html === undefined) {
      errors.push(`missing file: ${record.html.file}`);
    } else {
      if (sha256(html) !== record.html.sha256) {
        errors.push(`sha256 mismatch: ${record.html.file}`);
      }
      if (Buffer.byteLength(html, "utf8") !== record.html.bytes) {
        errors.push(`size mismatch: ${record.html.file}`);
      }
    }
  }
  return errors;
}

/** Verify a bundle directory against its manifest (hashes + entry streams). */
export async function verifySessionBundle(
  dir: string,
): Promise<BundleVerification> {
  let manifest: SessionBundleManifest;
  try {
    manifest = JSON.parse(
      await readFile(join(dir, BUNDLE_MANIFEST_FILE), "utf8"),
    ) as SessionBundleManifest;
  } catch (err) {
    return {
      ok: false,
      errors: [
        `cannot read ${BUNDLE_MANIFEST_FILE}: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  const files = new Map<string, string | undefined>();
  for (const record of manifest.sessions ?? []) {
    for (const file of [record.jsonl?.file, record.html?.file]) {
      if (!file) continue;
      files.set(file, await readFile(join(dir, file), "utf8").catch(() => undefined));
    }
  }
  const errors = verifyManifest(manifest, files);
  return { ok: errors.length === 0, errors, manifest };
}

/** Read and verify a single-file share bundle. */
export async function readShareBundle(
  file: string,
): Promise<BundleVerification & { files?: Record<string, string> }> {
  let payload: SessionShareBundle;
  try {
    payload = JSON.parse(await readFile(file, "utf8")) as SessionShareBundle;
  } catch (err) {
    return {
      ok: false,
      errors: [`cannot read share bundle: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (payload.format !== SHARE_FORMAT) {
    return { ok: false, errors: [`unexpected share format: ${String(payload.format)}`] };
  }
  if (payload.version !== 1) {
    return { ok: false, errors: [`unsupported share version: ${String(payload.version)}`] };
  }
  const files = payload.files ?? {};
  const errors = verifyManifest(payload.manifest, new Map(Object.entries(files)));
  return { ok: errors.length === 0, errors, manifest: payload.manifest, files };
}

export interface ParsedSessionImport {
  entries: SessionEntry[];
}

export function isSessionEntry(value: unknown): value is SessionEntry {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { type: unknown }).type === "string"
  );
}

/**
 * Normalise the import formats: `{ entries }` (native export), a bare
 * message array (legacy), or `{ messages }`.
 */
export function parseSessionImport(raw: unknown): ParsedSessionImport {
  if (Array.isArray(raw)) {
    const entries: SessionEntry[] = [];
    const ts = new Date().toISOString();
    for (const message of raw as Message[]) {
      if (message && typeof message === "object" && "role" in message && "content" in message) {
        entries.push({ type: "message", ts, message });
      }
    }
    return { entries };
  }
  const obj = raw as { entries?: unknown; messages?: unknown };
  if (Array.isArray(obj.entries) && obj.entries.every(isSessionEntry)) {
    return { entries: obj.entries };
  }
  if (Array.isArray(obj.messages)) {
    const ts = new Date().toISOString();
    const entries: SessionEntry[] = (obj.messages as Message[]).map((message) => ({
      type: "message",
      ts,
      message,
    }));
    return { entries };
  }
  return { entries: [] };
}

/**
 * Parse either a JSON export document or raw JSONL (one entry per line,
 * invalid/partial lines skipped exactly like replay).
 */
export function parseSessionImportText(text: string): ParsedSessionImport {
  if (!text.trim()) return { entries: [] };
  try {
    return parseSessionImport(JSON.parse(text));
  } catch {
    return { entries: parseSessionEntries(text) };
  }
}

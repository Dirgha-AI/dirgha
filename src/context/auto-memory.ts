/**
 * Opt-in cross-session auto-memory.
 *
 * Disabled by default (`autoMemory: false` in config). When enabled,
 * each completed turn records a compact note under
 * `~/.dirgha/auto-memory/<project-key>.md`, and every fresh session in
 * the same project loads the notes into its system prompt.
 *
 * Opt-out contract: every read/write path checks `enabled` first and
 * returns without creating directories or files. `/curator` operates on
 * an existing file only; it never creates one during a dry-run preview.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  MemoryContentRefusedError,
  assertMemoryContentSafe,
  filterPersistedMemoryForRead,
  reportMemoryRetrievalDrop,
} from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

export const AUTO_MEMORY_MAX_ENTRIES = 100;
export const AUTO_MEMORY_NOTE_MAX_CHARS = 400;

export interface AutoMemoryEntry {
  timestamp: string;
  text: string;
}

export interface AutoMemoryLocation {
  cwd?: string;
  home?: string;
  /** Explicit directory override (used by tests). */
  directory?: string;
}

export interface AutoMemoryOptions extends AutoMemoryLocation {
  enabled: boolean;
  now?: () => Date;
}

function projectSlug(cwd: string): string {
  const resolved = resolve(cwd);
  const base = basename(resolved)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "project";
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 12);
  return `${base}-${hash}`;
}

export function autoMemoryDirectory(loc: AutoMemoryLocation = {}): string {
  if (loc.directory) return loc.directory;
  const home = loc.home ?? homedir();
  return join(home, ".dirgha", "auto-memory");
}

export function autoMemoryFilePath(loc: AutoMemoryLocation = {}): string {
  const cwd = loc.cwd ?? process.cwd();
  return join(autoMemoryDirectory(loc), `${projectSlug(cwd)}.md`);
}

function cleanNote(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, AUTO_MEMORY_NOTE_MAX_CHARS);
}

function normalizeForCompare(text: string): string {
  return cleanNote(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function parseAutoMemoryEntries(text: string): AutoMemoryEntry[] {
  const out: AutoMemoryEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^-\s+\[([^\]]+)\]\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const note = cleanNote(match[2] ?? "");
    if (!note) continue;
    out.push({ timestamp: match[1] ?? "", text: note });
  }
  return out;
}

export function renderAutoMemoryFile(loc: AutoMemoryLocation, entries: AutoMemoryEntry[]): string {
  const cwd = resolve(loc.cwd ?? process.cwd());
  const lines = [
    `# Auto memory: ${basename(cwd)}`,
    "",
    `<!-- dirgha auto-memory for ${cwd}; opt-in via autoMemory: true -->`,
    "",
  ];
  for (const entry of entries) {
    lines.push(`- [${entry.timestamp}] ${entry.text}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Raw entry read. Bypasses the read-time content gate: internal callers only
 * (write checks, curation, the automatic assembly path, which gates itself).
 * Library consumers use the gated {@link readAutoMemoryEntries}.
 */
export async function readAutoMemoryEntriesTrusted(
  loc: AutoMemoryLocation = {},
): Promise<AutoMemoryEntry[]> {
  const path = autoMemoryFilePath(loc);
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (!text) return [];
  return parseAutoMemoryEntries(text);
}

function readAutoMemoryEntriesSyncTrusted(loc: AutoMemoryLocation = {}): AutoMemoryEntry[] {
  const path = autoMemoryFilePath(loc);
  if (!existsSync(path)) return [];
  try {
    return parseAutoMemoryEntries(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/**
 * Gated entry read: the default public library API. Each note is redacted and
 * scanned exactly as the assembly path would replay it; poisoned notes are
 * dropped and reported by rule id only. Nothing on disk is modified.
 */
export async function readAutoMemoryEntries(
  loc: AutoMemoryLocation = {},
): Promise<AutoMemoryEntry[]> {
  return gateAutoMemoryEntries(await readAutoMemoryEntriesTrusted(loc));
}

/** Synchronous gated entry read; same gate as {@link readAutoMemoryEntries}. */
export function readAutoMemoryEntriesSync(
  loc: AutoMemoryLocation = {},
): AutoMemoryEntry[] {
  return gateAutoMemoryEntries(readAutoMemoryEntriesSyncTrusted(loc));
}

export async function writeAutoMemoryEntries(
  loc: AutoMemoryLocation,
  entries: AutoMemoryEntry[],
): Promise<string> {
  // Validate before creating directories or writing: a poisoned note must
  // leave no file behind, not even an empty one.
  for (const entry of entries) assertMemoryContentSafe(entry.text);
  const dir = autoMemoryDirectory(loc);
  await mkdir(dir, { recursive: true });
  const path = autoMemoryFilePath(loc);
  const capped = entries.slice(-AUTO_MEMORY_MAX_ENTRIES);
  await writeFile(path, renderAutoMemoryFile(loc, capped), "utf8");
  return path;
}

/** Render the system-prompt block for this project, or "" when disabled/empty. */
export async function loadAutoMemoryContext(opts: AutoMemoryOptions): Promise<string> {
  if (!opts.enabled) return "";
  const entries = await readAutoMemoryEntriesTrusted(opts);
  return formatAutoMemoryContext(opts, sanitiseRetrievedEntries(entries));
}

export function loadAutoMemoryContextSync(opts: AutoMemoryOptions): string {
  if (!opts.enabled) return "";
  return formatAutoMemoryContext(opts, sanitiseRetrievedEntries(readAutoMemoryEntriesSyncTrusted(opts)));
}

/**
 * Gate a batch of entries for a library read: drop poisoned notes, report by
 * rule id only, and return the survivors with every field redacted.
 */
function gateAutoMemoryEntries(entries: AutoMemoryEntry[]): AutoMemoryEntry[] {
  const filtered = filterPersistedMemoryForRead(entries, (entry) =>
    redactMemoryText(`- [${entry.timestamp}] ${entry.text}`),
  );
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop("auto-memory", filtered.dropped, filtered.rules);
  }
  return filtered.kept.map(({ item }) => ({
    timestamp: redactMemoryText(item.timestamp),
    text: redactMemoryText(item.text),
  }));
}

/**
 * Read-time gate for the assembly path. A note already on disk may predate the
 * write gate or have been edited out of band, so it is redacted and scanned
 * again before it can be replayed into a prompt. The exact line that would be
 * rendered is scanned (timestamp included), so a poisoned timestamp cannot
 * smuggle an instruction past a check on the note text alone. Poisoned notes
 * are dropped and reported by rule id only; the file on disk is left untouched.
 */
function sanitiseRetrievedEntries(entries: AutoMemoryEntry[]): string[] {
  // Mirror the write path: redact first, then validate the final text.
  const filtered = filterPersistedMemoryForRead(entries, (entry) =>
    redactMemoryText(`- [${entry.timestamp}] ${entry.text}`),
  );
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop("auto-memory", filtered.dropped, filtered.rules);
  }
  return filtered.kept.map(({ text }) => text);
}

function formatAutoMemoryContext(loc: AutoMemoryLocation, lines: string[]): string {
  if (lines.length === 0) return "";
  const path = autoMemoryFilePath(loc);
  return `<auto_memory source="${path}">\n${lines.join("\n")}\n</auto_memory>`;
}

export interface RecordAutoMemoryResult {
  written: boolean;
  path?: string;
  reason?: "disabled" | "empty" | "duplicate" | "refused";
}

/**
 * Append one note to this project's auto-memory file. No-op (and zero
 * filesystem writes) when disabled or empty. Consecutive duplicates are
 * collapsed; the file is capped at the newest 100 entries.
 */
export async function recordAutoMemory(
  opts: AutoMemoryOptions,
  note: string,
): Promise<RecordAutoMemoryResult> {
  if (!opts.enabled) return { written: false, reason: "disabled" };
  const cleaned = cleanNote(note);
  if (!cleaned) return { written: false, reason: "empty" };
  try {
    assertMemoryContentSafe(cleaned);
  } catch (error) {
    if (error instanceof MemoryContentRefusedError) {
      return { written: false, reason: "refused" };
    }
    throw error;
  }

  const existing = await readAutoMemoryEntriesTrusted(opts);
  const last = existing[existing.length - 1];
  if (last && normalizeForCompare(last.text) === normalizeForCompare(cleaned)) {
    return { written: false, reason: "duplicate" };
  }
  const now = opts.now?.() ?? new Date();
  const next = [...existing, { timestamp: now.toISOString(), text: cleaned }];
  const path = await writeAutoMemoryEntries(opts, next);
  return { written: true, path };
}

/** Deterministic note recorded at the end of a completed session turn. */
export function makeTurnMemoryNote(prompt: string, stopReason?: string): string {
  const snippet = cleanNote(prompt);
  if (!snippet) return "";
  return stopReason
    ? `Session request (${stopReason}): ${snippet}`
    : `Session request: ${snippet}`;
}

/**
 * Bounded transcript search over saved sessions (`~/.dirgha/sessions/*.jsonl`).
 *
 * The transcript store is plain JSONL on disk, so this is a bounded scan:
 * at most `maxSessions` newest transcripts, at most `maxBytesPerSession` bytes
 * of each, and a bounded number of ranked results. Every match carries the
 * session id and a short snippet; message text goes through the same read
 * gate as the session reload path (`messageReadText`).
 */

import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createSessionStore, type SessionEntry } from "./session.js";
import { messageReadText } from "./session-read-gate.js";
import { gatePersistedTextForRead } from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

export const SESSION_SEARCH_DEFAULT_LIMIT = 20;
export const SESSION_SEARCH_MAX_LIMIT = 50;
export const SESSION_SEARCH_MAX_SESSIONS = 500;
export const SESSION_SEARCH_MAX_BYTES_PER_SESSION = 2 * 1024 * 1024;

export interface SessionSearchHit {
  id: string;
  title?: string;
  updatedAt: string;
  messageCount: number;
  path: string;
  score: number;
  snippet: string;
}

export interface SessionSearchOptions {
  directory?: string;
  limit?: number;
  maxSessions?: number;
  maxBytesPerSession?: number;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function tokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function makeSnippet(text: string, token: string, width = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.toLowerCase().indexOf(token.toLowerCase());
  if (at === -1) return flat.slice(0, width);
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

async function readBounded(path: string, maxBytes: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Search every saved session transcript for `query` (all whitespace-separated
 * tokens, case-insensitive), ranked by match count and recency.
 */
export async function searchSessionTranscripts(
  query: string,
  options: SessionSearchOptions = {},
): Promise<SessionSearchHit[]> {
  const wanted = tokens(query);
  if (wanted.length === 0) return [];
  const limit = clamp(options.limit, SESSION_SEARCH_DEFAULT_LIMIT, 1, SESSION_SEARCH_MAX_LIMIT);
  const maxSessions = clamp(
    options.maxSessions,
    SESSION_SEARCH_MAX_SESSIONS,
    1,
    SESSION_SEARCH_MAX_SESSIONS,
  );
  const maxBytes = clamp(
    options.maxBytesPerSession,
    SESSION_SEARCH_MAX_BYTES_PER_SESSION,
    1,
    SESSION_SEARCH_MAX_BYTES_PER_SESSION,
  );
  const directory = options.directory ?? createSessionStore().directory;

  const names = (await readdir(directory).catch(() => [] as string[])).filter(
    (name) => name.endsWith(".jsonl"),
  );
  const files: Array<{ id: string; path: string; updatedAt: string }> = [];
  for (const name of names) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => undefined);
    if (!info || !info.isFile()) continue;
    files.push({ id: name.slice(0, -".jsonl".length), path, updatedAt: info.mtime.toISOString() });
  }
  files.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));

  const hits: SessionSearchHit[] = [];
  for (const file of files.slice(0, maxSessions)) {
    let raw: string;
    try {
      raw = await readBounded(file.path, maxBytes);
    } catch {
      continue;
    }
    let title: string | undefined;
    let messageCount = 0;
    let score = 0;
    let snippet = "";
    let haystack = "";
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry: SessionEntry;
      try {
        entry = JSON.parse(line) as SessionEntry;
      } catch {
        continue; // tolerate a truncated/corrupt line
      }
      if (entry.type === "title" && typeof entry.title === "string") {
        title = gatePersistedTextForRead(redactMemoryText(entry.title), "session title") ?? undefined;
      } else if (entry.type === "message") {
        messageCount += 1;
        const text = messageReadText(entry.message);
        const lower = text.toLowerCase();
        haystack += `${lower}\n`;
        const lineMatches = wanted.reduce((n, token) => n + countMatches(lower, token), 0);
        if (lineMatches > 0) {
          score += lineMatches;
          if (!snippet) snippet = makeSnippet(text, wanted[0]!);
        }
      }
    }
    if (score === 0) continue;
    // Every query token must appear somewhere in the transcript text.
    if (!wanted.every((token) => haystack.includes(token))) continue;
    hits.push({
      id: file.id,
      title,
      updatedAt: file.updatedAt,
      messageCount,
      path: file.path,
      score,
      snippet: snippet || "(match in transcript metadata)",
    });
  }

  hits.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.updatedAt < b.updatedAt ? 1 : -1,
  );
  return hits.slice(0, limit);
}

/** Picker rows (id/name/updated) for a filtered resume list. */
export function searchHitsAsSummaries(
  hits: readonly SessionSearchHit[],
): Array<{ id: string; title?: string; updatedAt: string; messageCount: number; path: string }> {
  return hits.map((hit) => ({
    id: hit.id,
    title: hit.title,
    updatedAt: hit.updatedAt,
    messageCount: hit.messageCount,
    path: hit.path,
  }));
}

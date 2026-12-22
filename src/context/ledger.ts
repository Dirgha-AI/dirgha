/**
 * Append-only ledger + living markdown digest.
 *
 * The agent's memory across sessions is two files — a JSONL ledger of
 * every decision/result (immutable, sortable, searchable) and a
 * markdown digest of what's been learned (mutable, model-readable).
 *
 *   ~/.dirgha/ledger/<scope>.jsonl    — append-only events
 *   ~/.dirgha/ledger/<scope>.md       — living digest, agent rewrites
 *
 * Together they make the agent restart-safe: a fresh agent reads the
 * digest for narrative context and tails the JSONL for recent state,
 * picks up where the previous session left off.
 *
 * Scopes are arbitrary strings — typical patterns:
 *   - "default"         — global cross-session memory
 *   - "<repo-name>"     — per-repo project context
 *   - "<task-id>"       — a specific long-running goal
 */

import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertMemoryContentSafe,
  filterPersistedMemoryForRead,
  gatePersistedTextForRead,
  reportMemoryRetrievalDrop,
  scanPersistedMemoryForRead,
} from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";

export type LedgerEntryKind =
  | "goal" // user-stated goal or sub-goal
  | "decision" // an irreversible choice made
  | "observation" // something learned during work
  | "experiment" // ran X, got Y
  | "metric" // raw measurement
  | "note" // free-form
  | "compaction"; // digest was rewritten

export interface LedgerEntry {
  ts: string;
  kind: LedgerEntryKind;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface LedgerScope {
  name: string;
  jsonlPath: string;
  digestPath: string;
}

const DEFAULT_DIR = ".dirgha/ledger";

export function ledgerScope(
  name: string,
  home: string = homedir(),
): LedgerScope {
  const dir = join(home, DEFAULT_DIR);
  return {
    name,
    jsonlPath: join(dir, `${name}.jsonl`),
    digestPath: join(dir, `${name}.md`),
  };
}

async function ensureDir(path: string): Promise<void> {
  const dir = dirname(path);
  if (!dir || dir === path) return;
  const info = await stat(dir).catch(() => undefined);
  if (!info) await mkdir(dir, { recursive: true });
}

export async function appendLedger(
  scope: LedgerScope,
  entry: Omit<LedgerEntry, "ts">,
): Promise<void> {
  // Ledger entries are replayed into a later prompt, so validate the text
  // itself. Checked outside the IO try/catch: a refusal is a content error,
  // not an IO failure, and must not be silently swallowed.
  assertMemoryContentSafe(entry.text);
  try {
    await ensureDir(scope.jsonlPath);
    const full: LedgerEntry = { ts: new Date().toISOString(), ...entry };
    await appendFile(scope.jsonlPath, JSON.stringify(full) + "\n", "utf8");
  } catch {
    /* swallow — ledger writes never break the run */
  }
}

/**
 * Raw ledger read. Bypasses the read-time content gate, so it is reserved for
 * internal callers that must see exactly what is on disk: write checks,
 * curation and CLI display paths that run {@link filterLedgerEntriesForRead}
 * themselves. Library consumers use the gated {@link readLedger}.
 */
export async function readLedgerTrusted(
  scope: LedgerScope,
  limit?: number,
): Promise<LedgerEntry[]> {
  const text = await readFile(scope.jsonlPath, "utf8").catch(() => "");
  if (!text) return [];
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  const start =
    limit !== undefined && lines.length > limit ? lines.length - limit : 0;
  const out: LedgerEntry[] = [];
  for (let i = start; i < lines.length; i++) {
    try {
      out.push(JSON.parse(lines[i]) as LedgerEntry);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

/**
 * Gated ledger read: the default public library API. Each entry is redacted
 * and scanned as it would be replayed; poisoned entries are dropped and
 * reported by rule id only. The file on disk is never modified.
 */
export async function readLedger(
  scope: LedgerScope,
  limit?: number,
): Promise<LedgerEntry[]> {
  return gateLedgerItems(
    await readLedgerTrusted(scope, limit),
    (entry) => entry,
    "ledger read",
  ).map(({ entry }) => entry);
}

/** Raw substring search over the ledger; see {@link readLedgerTrusted}. */
export async function searchLedgerTrusted(
  scope: LedgerScope,
  query: string,
): Promise<LedgerEntry[]> {
  const all = await readLedgerTrusted(scope);
  const q = query.toLowerCase();
  return all.filter((e) => e.text.toLowerCase().includes(q));
}

/** Gated substring search; the default public library API. */
export async function searchLedger(
  scope: LedgerScope,
  query: string,
): Promise<LedgerEntry[]> {
  return gateLedgerItems(
    await searchLedgerTrusted(scope, query),
    (entry) => entry,
    "ledger search",
  ).map(({ entry }) => entry);
}

// --- Lightweight TF-IDF cosine ranking over ledger entries -----------
// Avoids any external dependency. Tokenisation: lowercase, strip
// punctuation, split on whitespace, drop very short tokens. Same
// scheme used by embedist's CLI RAG (see Embedist memory note).

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "of",
  "to",
  "in",
  "on",
  "for",
  "with",
  "by",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "it",
  "this",
  "that",
  "these",
  "those",
  "i",
  "we",
  "you",
  "they",
  "he",
  "she",
  "as",
  "at",
  "from",
  "if",
  "then",
  "than",
  "so",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "will",
  "would",
  "can",
  "could",
  "should",
  "may",
  "might",
]);

function tokenise(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function termCounts(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

function cosineRank(
  query: string,
  entries: LedgerEntry[],
): Array<{ entry: LedgerEntry; score: number }> {
  const docs = entries.map((e) => tokenise(e.text + " " + (e.kind ?? "")));
  const N = docs.length;
  if (N === 0) return [];
  const df = new Map<string, number>();
  for (const d of docs)
    for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string): number =>
    Math.log((N + 1) / ((df.get(t) ?? 0) + 1)) + 1;

  const qTokens = tokenise(query);
  if (qTokens.length === 0) return [];
  const qCounts = termCounts(qTokens);
  const qVec = new Map<string, number>();
  for (const [t, c] of qCounts) qVec.set(t, c * idf(t));

  const scored: Array<{ entry: LedgerEntry; score: number }> = [];
  for (let i = 0; i < N; i++) {
    const dCounts = termCounts(docs[i]);
    const dVec = new Map<string, number>();
    for (const [t, c] of dCounts) dVec.set(t, c * idf(t));
    let dot = 0,
      qNorm = 0,
      dNorm = 0;
    for (const [, w] of qVec) qNorm += w * w;
    for (const [, w] of dVec) dNorm += w * w;
    for (const [t, w] of qVec) {
      const dw = dVec.get(t);
      if (dw !== undefined) dot += w * dw;
    }
    const denom = Math.sqrt(qNorm) * Math.sqrt(dNorm);
    if (denom > 0 && dot > 0)
      scored.push({ entry: entries[i], score: dot / denom });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/**
 * TF-IDF cosine search over the ledger. Returns the top-K entries
 * ranked by relevance. When the query has no useful tokens, falls back
 * to substring search so callers don't get empty results from short
 * queries like "ok".
 */
export async function searchLedgerRankedTrusted(
  scope: LedgerScope,
  query: string,
  opts: { topK?: number } = {},
): Promise<Array<{ entry: LedgerEntry; score: number }>> {
  const topK = opts.topK ?? 5;
  const all = await readLedgerTrusted(scope);
  const ranked = cosineRank(query, all);
  if (ranked.length > 0) return ranked.slice(0, topK);
  // Fallback: substring search wrapped in the same shape so callers
  // don't have to special-case "no useful tokens".
  const q = query.toLowerCase();
  const subs = all.filter((e) => e.text.toLowerCase().includes(q));
  return subs
    .slice(-topK)
    .reverse()
    .map((entry) => ({ entry, score: 0 }));
}

/** Gated ranked search; the default public library API. Scores are kept. */
export async function searchLedgerRanked(
  scope: LedgerScope,
  query: string,
  opts: { topK?: number } = {},
): Promise<Array<{ entry: LedgerEntry; score: number }>> {
  return gateLedgerItems(
    await searchLedgerRankedTrusted(scope, query, opts),
    (hit) => hit.entry,
    "ledger search",
  ).map(({ item, entry }) => ({ entry, score: item.score }));
}

export async function writeDigest(
  scope: LedgerScope,
  content: string,
): Promise<void> {
  assertMemoryContentSafe(content);
  await ensureDir(scope.digestPath);
  await writeFile(scope.digestPath, content, "utf8");
  await appendLedger(scope, { kind: "compaction", text: "digest rewritten" });
}

/**
 * Raw digest read; see {@link readLedgerTrusted}. CLI displays use this plus
 * {@link gateLedgerDigestForRead} so they can tell "withheld" from "empty".
 */
export async function readDigestTrusted(scope: LedgerScope): Promise<string> {
  return readFile(scope.digestPath, "utf8").catch(() => "");
}

/**
 * Gated digest read: the default public library API. The digest is redacted
 * and scanned as one block; a poisoned digest is dropped whole (returned as
 * "") and reported by rule id only. The file on disk is never modified.
 */
export async function readDigest(scope: LedgerScope): Promise<string> {
  const raw = await readDigestTrusted(scope);
  if (!raw.trim()) return raw;
  const redacted = redactMemoryText(raw);
  const scan = scanPersistedMemoryForRead(redacted);
  if (scan.allowed) return redacted;
  reportMemoryRetrievalDrop("ledger digest", 1, scan.rules);
  return "";
}

/**
 * Render the ledger context for a fresh-agent boot. Combines the
 * digest (narrative summary) with a tail of the most recent N entries
 * (recent decisions / observations). Returns empty string when the
 * scope has no content.
 */
export interface LedgerStore {
  scope: LedgerScope;
  append(entry: Omit<LedgerEntry, "ts">): Promise<void>;
  read(limit?: number): Promise<LedgerEntry[]>;
  search(query: string): Promise<LedgerEntry[]>;
  render(opts?: { tailEntries?: number }): Promise<string>;
}

export function createLedgerStore(
  name: string,
  home: string = homedir(),
): LedgerStore {
  const scope = ledgerScope(name, home);
  return {
    scope,
    append: (entry) => appendLedger(scope, entry),
    read: (limit?) => readLedger(scope, limit),
    search: (query) => searchLedger(scope, query),
    render: (opts?) => renderLedgerContext(scope, opts),
  };
}

export async function renderLedgerContext(
  scope: LedgerScope,
  opts: { tailEntries?: number } = {},
): Promise<string> {
  const digest = sanitiseRetrievedBlock(await readDigestTrusted(scope), "ledger digest");
  const tail = await readLedgerTrusted(scope, opts.tailEntries ?? 20);
  // Mirror the write path: redact first, then validate the exact line that
  // would be rendered (kind and timestamp included, not just the text).
  const filteredTail = filterPersistedMemoryForRead(tail, (entry) =>
    redactMemoryText(`[${entry.ts}] (${entry.kind}) ${entry.text}`),
  );
  if (filteredTail.dropped > 0) {
    reportMemoryRetrievalDrop("ledger tail", filteredTail.dropped, filteredTail.rules);
  }
  const tailLines = filteredTail.kept.map(({ text }) => text);
  if (!digest && tailLines.length === 0) return "";
  const sections: string[] = [];
  if (digest.trim()) {
    sections.push(
      `<ledger_digest scope="${scope.name}">\n${digest.trim()}\n</ledger_digest>`,
    );
  }
  if (tailLines.length > 0) {
    sections.push(
      `<ledger_tail scope="${scope.name}" count="${tailLines.length}">\n${tailLines.join("\n")}\n</ledger_tail>`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Read-time gate for one persisted-memory block. The digest may predate the
 * write gate or have been edited out of band, so it is redacted and scanned
 * again before it can be replayed into a prompt. A poisoned block is dropped
 * whole (partial instructions are not trustworthy) and reported by rule id
 * only; the file on disk is left untouched.
 */
function sanitiseRetrievedBlock(text: string, surface: string): string {
  const filtered = filterPersistedMemoryForRead([text], (block) => redactMemoryText(block));
  if (filtered.dropped > 0) reportMemoryRetrievalDrop(surface, filtered.dropped, filtered.rules);
  return filtered.kept[0]?.text ?? "";
}

/** One ledger entry that passed the operator read gate, with redacted fields. */
export interface LedgerReadEntry {
  entry: LedgerEntry;
  ts: string;
  kind: string;
  text: string;
}

/**
 * Read-time gate for operator displays of the ledger (CLI tail/search/show).
 * Scans the exact fields a display prints, drops poisoned entries, and reports
 * one aggregate drop by rule id only. The file on disk is never modified.
 */
export function filterLedgerEntriesForRead(
  entries: readonly LedgerEntry[],
  surface: string,
): LedgerReadEntry[] {
  const filtered = filterPersistedMemoryForRead(entries, (entry) =>
    redactMemoryText(`[${entry.ts}] (${entry.kind}) ${entry.text}`),
  );
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop(surface, filtered.dropped, filtered.rules);
  }
  return filtered.kept.map(({ item }) => ({
    entry: item,
    ts: redactMemoryText(item.ts),
    kind: redactMemoryText(item.kind),
    text: redactMemoryText(item.text),
  }));
}

/** Ranked ledger hit that passed the operator read gate, with redacted fields. */
export interface LedgerRankedRead {
  score: number;
  ts: string;
  kind: string;
  text: string;
}

/** Same gate for ranked search results, preserving each hit's score. */
export function filterLedgerRankedForRead(
  ranked: ReadonlyArray<{ entry: LedgerEntry; score: number }>,
  surface: string,
): LedgerRankedRead[] {
  const filtered = filterPersistedMemoryForRead(ranked, (hit) =>
    redactMemoryText(`[${hit.entry.ts}] (${hit.entry.kind}) ${hit.entry.text}`),
  );
  if (filtered.dropped > 0) {
    reportMemoryRetrievalDrop(surface, filtered.dropped, filtered.rules);
  }
  return filtered.kept.map(({ item }) => ({
    score: item.score,
    ts: redactMemoryText(item.entry.ts),
    kind: redactMemoryText(item.entry.kind),
    text: redactMemoryText(item.entry.text),
  }));
}

/**
 * Gate the digest for an operator display. Returns the redacted digest, or
 * `null` when it is withheld (the drop is already reported by rule id).
 */
export function gateLedgerDigestForRead(
  digest: string,
  surface: string,
): string | null {
  if (!digest.trim()) return digest;
  return gatePersistedTextForRead(redactMemoryText(digest), surface);
}

/**
 * Shared gate for library reads that return whole entries. The exact text a
 * consumer can read is scanned (entry line plus metadata, all redacted first);
 * rejected items are dropped and reported by rule id only. Kept entries come
 * back redacted, never as the on-disk originals.
 */
function gateLedgerItems<T>(
  items: readonly T[],
  toEntry: (item: T) => LedgerEntry,
  surface: string,
): Array<{ item: T; entry: LedgerEntry }> {
  const kept: Array<{ item: T; entry: LedgerEntry }> = [];
  const rules: string[] = [];
  let dropped = 0;
  for (const item of items) {
    const entry = toEntry(item);
    // Scan every field a library consumer can read, each on its own line: the
    // note text keeps its line starts (so a `<system>` marker is not hidden
    // behind a display prefix), and ts/kind are scanned as a bracketed line.
    const scanText = [
      redactMemoryText(entry.text),
      redactMemoryText(`[${entry.ts}] (${entry.kind})`),
      ...(entry.metadata === undefined
        ? []
        : [redactMemoryText(JSON.stringify(entry.metadata))]),
    ].join("\n");
    const scan = scanPersistedMemoryForRead(scanText);
    if (!scan.allowed) {
      dropped++;
      for (const rule of scan.rules) if (!rules.includes(rule)) rules.push(rule);
      continue;
    }
    kept.push({
      item,
      entry: {
        ts: redactMemoryText(entry.ts),
        kind: redactMemoryText(entry.kind) as LedgerEntryKind,
        text: redactMemoryText(entry.text),
        ...(entry.metadata !== undefined
          ? { metadata: redactMetadataValue(entry.metadata) as Record<string, unknown> }
          : {}),
      },
    });
  }
  if (dropped > 0) reportMemoryRetrievalDrop(surface, dropped, rules);
  return kept;
}

/** Recursively redact metadata values and keys before a gated read returns them. */
function redactMetadataValue(value: unknown): unknown {
  if (typeof value === "string") return redactMemoryText(value);
  if (Array.isArray(value)) return value.map(redactMetadataValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[redactMemoryText(key)] = redactMetadataValue(inner);
    }
    return out;
  }
  return value;
}

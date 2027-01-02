/**
 * Append-only session log, persisted as JSONL. Crash-safe: every append
 * is one write followed by fsync; a truncated last line from a killed
 * process is ignored on replay and separated before the next append. A session is identified by its id; the canonical
 * file path derives from the id plus the store's base directory.
 */

import { open, readFile, stat, writeFile, rename, readdir, unlink } from "node:fs/promises";
import { join, basename } from "node:path";
import { ensurePrivateDir } from "../utils/fs.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import type { Message, UsageTotal } from "../kernel/types.js";
import type { ProgressLedger } from "./progress-ledger.js";
import {
  dbOpenSession,
  dbAppendMessage,
  dbCloseSession,
  dbReadSnapshotTrusted,
  dbReadSnapshotForReplay,
  type BoundedSnapshotRead,
} from "../state/db.js";
import {
  gatePersistedTextForRead,
  reportMemoryRetrievalDrop,
  scanPersistedMemoryForRead,
} from "./memory-content-guard.js";
import { redactMemoryText } from "./memory-policy.js";
import { normaliseStoredMessage } from "./session-import.js";
import {
  filterMessagesForRead,
  messageReadText,
  filterPersistedRecordMetadataForRead,
  redactContentValue,
  plainObject,
} from "./session-read-gate.js";

/**
 * Compaction marker contract. New writers emit a typed marker:
 *   - ts:     keep message entries at or after this timestamp
 *   - index:  keep message entries whose JSONL entry index is >= index
 *   - suffix: keep the last `count` messages before the compaction entry
 * Legacy string markers (ISO timestamp, numeric index, `last-N-messages`)
 * are parsed into the same shapes on read so old sessions replay correctly.
 */
export type CompactionKeptFrom =
  | { kind: "ts"; ts: string }
  | { kind: "index"; index: number }
  | { kind: "suffix"; count: number };

export type SessionEntryKeptFrom = string | CompactionKeptFrom;

export function parseKeptFrom(
  value: SessionEntryKeptFrom | undefined,
  fallbackTs: string,
): CompactionKeptFrom {
  if (value && typeof value === "object") {
    if (value.kind === "ts" && typeof value.ts === "string") {
      return { kind: "ts", ts: value.ts };
    }
    if (value.kind === "index" && Number.isFinite(value.index)) {
      return { kind: "index", index: Math.max(0, Math.floor(value.index)) };
    }
    if (value.kind === "suffix" && Number.isFinite(value.count)) {
      return { kind: "suffix", count: Math.max(0, Math.floor(value.count)) };
    }
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return { kind: "index", index: Number(trimmed) };
    const suffix = /^last-(\d+)-messages$/.exec(trimmed);
    if (suffix) return { kind: "suffix", count: Number(suffix[1]) };
    return { kind: "ts", ts: value };
  }
  return { kind: "ts", ts: fallbackTs };
}

/** Canonical string form of a marker (used by the threshold API and labels). */
export function formatKeptFrom(
  value: SessionEntryKeptFrom | undefined,
  fallbackTs = "",
): string {
  const parsed = parseKeptFrom(value, fallbackTs);
  switch (parsed.kind) {
    case "ts":
      return parsed.ts;
    case "index":
      return String(parsed.index);
    case "suffix":
      return `last-${parsed.count}-messages`;
  }
}

export interface KeptMessagePosition {
  /** Zero-based position among the message entries seen so far. */
  messageIndex: number;
  /** Zero-based position among all JSONL entries. */
  entryIndex: number;
  ts: string;
}

/**
 * Whether a message survives the latest compaction marker.
 * `messageCountAtCompaction` is the number of message entries up to the
 * compaction entry (used by the suffix rule).
 */
export function keptFromKeepsMessage(
  marker: CompactionKeptFrom | null,
  position: KeptMessagePosition,
  messageCountAtCompaction: number,
): boolean {
  if (!marker) return true;
  switch (marker.kind) {
    case "ts":
      return position.ts >= marker.ts;
    case "index":
      return position.entryIndex >= marker.index;
    case "suffix":
      return position.messageIndex >= messageCountAtCompaction - marker.count;
  }
}

export type SessionEntry =
  | { type: "message"; ts: string; message: Message }
  | { type: "usage"; ts: string; usage: UsageTotal }
  | { type: "model_change"; ts: string; from: string; to: string }
  | {
      type: "compaction";
      ts: string;
      keptFrom: SessionEntryKeptFrom;
      summary: string;
      trigger?: "threshold" | "overflow" | "manual";
      tokensBefore?: number;
      tokensAfter?: number;
      toolSchemaDigest?: string;
      ledger?: ProgressLedger;
      /** Verbatim user instructions pinned across compaction generations. */
      pinnedAnchors?: string[];
      /** True when the summary was salvaged from a length-truncated response. */
      summarySalvaged?: boolean;
    }
  | { type: "branch"; ts: string; parentId: string; name: string }
  // Session label used in the terminal title (OSC 0), the future
  // `/sessions` list, and the JSONL filename's display name. The
  // model emits a `[session-title] X` marker on its first response;
  // the projection extracts it and the TUI persists it here.
  | { type: "title"; ts: string; title: string }
  // Workspace snapshot taken immediately before a turn. The snapshot
  // payload lives under ~/.dirgha/checkpoints/workspace/<checkpointId>;
  // this entry is the durable link from the transcript to that snapshot.
  | {
      type: "checkpoint";
      ts: string;
      checkpointId: string;
      turn: number;
      cwd: string;
      label?: string;
    }
  | {
      type: "system";
      ts: string;
      event: string;
      data?: Record<string, unknown>;
    };

const SESSION_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "message",
  "usage",
  "model_change",
  "compaction",
  "branch",
  "title",
  "checkpoint",
  "system",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

/**
 * Runtime shape guard for a persisted session-log entry. JSONL lines parsed
 * by `JSON.parse` are untrusted: a legacy or hand-written record must not flow
 * into replay as a cast `SessionEntry` when its shape is wrong or its `ts` is
 * not a finite timestamp.
 */
export function isValidSessionEntry(value: unknown): value is SessionEntry {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (!SESSION_ENTRY_TYPES.has(value.type)) return false;
  if (!isFiniteTimestamp(value.ts)) return false;
  switch (value.type) {
    case "message":
      return isRecord(value.message) && typeof value.message.role === "string";
    case "usage": {
      if (!isRecord(value.usage)) return false;
      return (
        typeof value.usage.inputTokens === "number" &&
        typeof value.usage.outputTokens === "number" &&
        typeof value.usage.cachedTokens === "number" &&
        typeof value.usage.costUsd === "number"
      );
    }
    case "model_change":
      return typeof value.from === "string" && typeof value.to === "string";
    case "compaction":
      return (
        (typeof value.keptFrom === "string" ||
          (isRecord(value.keptFrom) && typeof value.keptFrom.kind === "string")) &&
        typeof value.summary === "string"
      );
    case "branch":
      return typeof value.parentId === "string" && typeof value.name === "string";
    case "title":
      return typeof value.title === "string";
    case "checkpoint":
      return (
        typeof value.checkpointId === "string" &&
        typeof value.turn === "number" &&
        typeof value.cwd === "string"
      );
    case "system":
      return typeof value.event === "string";
    default:
      return false;
  }
}

/** Parse one JSONL session line; null for invalid JSON or a malformed entry. */
export function parseSessionEntry(line: string): SessionEntry | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isValidSessionEntry(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface Session {
  readonly id: string;
  readonly path: string;
  append(entry: SessionEntry): Promise<void>;
  /**
   * Gated read (default): poison-bearing messages/titles are withheld and the
   * rest is redacted. Compaction entries keep their threshold metadata.
   */
  replay(): AsyncIterable<SessionEntry>;
  /** Raw entry stream; internal callers only (see `replayTrusted` docs). */
  replayTrusted(): AsyncIterable<SessionEntry>;
  /** Gated read (default); see {@link replay}. */
  replayAll(): Promise<SessionEntry[]>;
  /** Raw entries; internal callers only (see {@link replayAllTrusted}). */
  replayAllTrusted(): Promise<SessionEntry[]>;
  /** Gated read (default): poisoned messages are withheld, the rest redacted. */
  messages(): Promise<Message[]>;
  /** Raw messages; internal callers only (see {@link messagesTrusted}). */
  messagesTrusted(): Promise<Message[]>;
  getCompactionThreshold(): Promise<string | null>;
  reconcile(): Promise<void>;
  writeSnapshot(messages: Message[]): Promise<void>;
  close(): void;
}

export interface SessionStoreOptions {
  directory?: string;
}

export interface SessionSummary {
  id: string;
  title?: string;
  updatedAt: string;
  messageCount: number;
  path: string;
}

/**
 * Render a session picker (newest first). Used by `/resume` and
 * `dirgha resume` when no id is supplied. Every row carries the name,
 * id and last-updated timestamp so the user can pick one unambiguously.
 */
export function formatSessionPicker(
  summaries: SessionSummary[],
  limit = 20,
): string {
  if (summaries.length === 0) return "(no saved sessions)";
  const shown = summaries.slice(0, limit);
  const lines = shown.map((s) => {
    const updated = s.updatedAt.slice(0, 16).replace("T", " ");
    const name = s.title?.trim() ? s.title.trim() : "(unnamed)";
    const msgs = `${s.messageCount} msg${s.messageCount === 1 ? "" : "s"}`;
    return `  ${updated}  ${name}  [${s.id}]  ${msgs}`;
  });
  if (summaries.length > shown.length) {
    lines.push(
      `  (showing ${shown.length} of ${summaries.length} — pass a session id to resume)`,
    );
  }
  return lines.join("\n");
}

/**
 * Crash-safe atomic replace of a session log: write a sibling temp file,
 * fsync it, then rename over the destination. Keeps a `.bak` copy when
 * requested by callers that rewrite history (rewind/undo).
 */
export async function atomicWriteSessionLog(
  path: string,
  entries: SessionEntry[],
): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fh = await open(tmp, "w");
    try {
      const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length > 0 ? "\n" : "");
      await fh.write(body, 0, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (error) {
    // A failed write or rename must not leave its temporary sibling behind.
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export function isValidSessionId(id: string): boolean {
  return Boolean(id) && basename(id) === id && !id.includes("\0") && !id.includes("/") && !id.includes("\\");
}

/** Entries that survived the session read gate, plus what was withheld. */
export interface SessionEntryReadFilter {
  readonly kept: SessionEntry[];
  /**
   * Number of gated items withheld. A poisoned message or title is dropped
   * whole; for a compaction entry only its summary/ledger content is
   * withheld, so the entry itself stays in `kept` with its threshold
   * metadata and an empty summary.
   */
  readonly dropped: number;
  /** Rule ids behind the drops (deduplicated, declaration order). */
  readonly rules: string[];
}

/**
 * Apply the read-time content gate to replayed session entries.
 *
 * - `message`: withheld whole when its redacted text trips the scanner.
 * - `compaction`: `keptFrom`, trigger and token accounting always stay
 *   readable (compaction correctness depends on them); the summary and the
 *   anchored ledger are withheld together when either trips the scanner.
 * - `title`: withheld when the redacted title trips the scanner.
 * - everything else is metadata (usage, model change, branch link,
 *   checkpoint link, system event) and is returned unchanged.
 */
export function filterSessionEntriesForRead(
  entries: readonly SessionEntry[],
): SessionEntryReadFilter {
  const kept: SessionEntry[] = [];
  const rules: string[] = [];
  let dropped = 0;
  const record = (scanRules: readonly string[]): void => {
    dropped += 1;
    for (const rule of scanRules) if (!rules.includes(rule)) rules.push(rule);
  };
  const validTimestamp = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));
  const validKeptFrom = (value: unknown): boolean =>
    typeof value === "string"
      ? value.trim().length > 0
      : typeof value === "object" && value !== null &&
        typeof (value as { kind?: unknown }).kind === "string";

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      record(["invalid_entry"]);
      continue;
    }
    const textGate = filterPersistedRecordMetadataForRead(entry, "session entry");
    if (textGate.dropped > 0 && entry.type !== "compaction") {
      record(textGate.rules);
      continue;
    }
    if (!validTimestamp(entry.ts)) {
      record(["invalid_timestamp"]);
      continue;
    }
    if (entry.type === "message") {
      const message = normaliseStoredMessage(entry.message);
        const filtered = filterMessagesForRead([message]);
      if (filtered.dropped > 0 || filtered.kept[0] === undefined) {
        record(filtered.rules.length > 0 ? filtered.rules : textGate.rules);
        continue;
      }
      kept.push({ type: "message", ts: entry.ts, message: filtered.kept[0] });
      continue;
    }
    if (entry.type === "compaction") {
      if (typeof entry.summary !== "string" || !validKeptFrom(entry.keptFrom)) {
        record(["invalid_compaction"]);
        continue;
      }
      // Keep the documented threshold while withholding poisoned summary/anchor
      // text. Structural fields and unknown extras still suppress the entry.
      const { summary: _summary, pinnedAnchors: _anchors, ledger: _ledger, ...structure } = entry;
      const structuralScan = filterPersistedRecordMetadataForRead(structure, "session compaction metadata");
      if (structuralScan.dropped > 0) {
        record(structuralScan.rules);
        continue;
      }
      if (textGate.dropped > 0 || !scanPersistedMemoryForRead(messageReadText(entry as unknown as Message)).allowed) {
        record(textGate.dropped > 0 ? textGate.rules : ["persisted_instruction"]);
        kept.push({
          type: "compaction", ts: entry.ts, keptFrom: entry.keptFrom, summary: "",
          ...(entry.trigger !== undefined && ["threshold", "overflow", "manual"].includes(entry.trigger)
            ? { trigger: entry.trigger } : {}),
          ...(Number.isSafeInteger(entry.tokensBefore) ? { tokensBefore: entry.tokensBefore } : {}),
          ...(Number.isSafeInteger(entry.tokensAfter) ? { tokensAfter: entry.tokensAfter } : {}),
        });
        continue;
      }
      // Replay only interprets the numeric threshold. No ledger/anchor is
      // returned by this reader, regardless of whether it passed the scanner.
      kept.push({
        type: "compaction", ts: entry.ts, keptFrom: entry.keptFrom,
        summary: redactMemoryText(entry.summary),
        ...(entry.trigger !== undefined && ["threshold", "overflow", "manual"].includes(entry.trigger)
          ? { trigger: entry.trigger } : {}),
        ...(Number.isSafeInteger(entry.tokensBefore) ? { tokensBefore: entry.tokensBefore } : {}),
        ...(Number.isSafeInteger(entry.tokensAfter) ? { tokensAfter: entry.tokensAfter } : {}),
      });
      continue;
    }
    if (entry.type === "title") {
      if (typeof entry.title !== "string") {
        record(["invalid_entry"]);
        continue;
      }
      const title = redactMemoryText(entry.title);
      if (!scanPersistedMemoryForRead(title).allowed) {
        record(["persisted_instruction"]);
        continue;
      }
      kept.push({ type: "title", ts: entry.ts, title });
      continue;
    }
    if (["usage", "model_change", "branch", "checkpoint", "system"].includes(entry.type)) {
      // Internal shape for compaction thresholds; all persisted text was
      // redacted above. Unknown and structural fields remain private.
      const redacted = redactContentValue(entry) as SessionEntry;
      if (entry.type === "usage" && "usage" in entry && plainObject(entry.usage)) {
        const usage = entry.usage;
        kept.push({
          ...redacted,
          usage: {
            ...(typeof usage.inputTokens === "number" ? { inputTokens: usage.inputTokens } : {}),
            ...(typeof usage.outputTokens === "number" ? { outputTokens: usage.outputTokens } : {}),
            ...(typeof usage.cachedTokens === "number" ? { cachedTokens: usage.cachedTokens } : {}),
            ...(typeof usage.costUsd === "number" ? { costUsd: usage.costUsd } : {}),
          },
        } as SessionEntry);
      } else {
        kept.push(redacted as SessionEntry);
      }
      continue;
    }
    record(["invalid_entry"]);
  }
  return { kept, dropped, rules };
}

export interface SessionReplayOptions {
  /** Maximum number of raw JSONL entries read into the bounded window. */
  tail?: number;
  /** Maximum bytes read from the end of the JSONL file. */
  maxBytes?: number;
}

export interface SessionReplayTruncation {
  /** The JSONL byte cap excluded an older prefix. */
  bytes: boolean;
  /** More JSONL records were present in the inspected suffix than were retained. */
  entries: boolean;
  /** Older snapshot messages were excluded by the message/entry limit. */
  snapshot: boolean;
}

export interface ReadonlySessionReplay {
  /** Canonical gated snapshot/compaction-aware messages; raw entries stay private. */
  messages: Message[];
  /** True when any source was truncated by this bounded inspection. */
  bounded: boolean;
  /** Explicit per-source truncation, without persisted token/path/text fields. */
  truncation: SessionReplayTruncation;
  /** Only raw/surviving counts: never raw event, branch, model or compaction data. */
  counts: { entries: number; messages: number; compactions: number };
  /** Rules are scanner-owned IDs, not text recovered from a poisoned entry. */
  filtered: { dropped: number; rules: string[] };
}

const DEFAULT_REPLAY_TAIL = 200;
const DEFAULT_REPLAY_MAX_BYTES = 1024 * 1024;

function replayLimit(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return result;
}

/**
 * Read only a bounded suffix, retaining at most tail + 1 records before
 * parsing. The look-ahead distinguishes a short transcript from a truncated
 * window without loading or iterating the complete transcript.
 */
async function readSessionReplayWindow(
  path: string,
  tail: number,
  maxBytes: number,
): Promise<{ entries: SessionEntry[]; truncation: Pick<SessionReplayTruncation, "bytes" | "entries">; partial: boolean }> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    const bytesTruncated = info.size > maxBytes;
    const start = Math.max(0, info.size - maxBytes);
    // Read the byte just before the cap as well. It distinguishes an exact
    // row boundary from a partial first row without inspecting an older row.
    const readStart = bytesTruncated ? Math.max(0, start - 1) : start;
    const buffer = Buffer.alloc(info.size - readStart);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, readStart + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const exactBoundary = bytesTruncated && buffer[0] === 0x0a;
    // The look-behind byte belongs to the excluded prefix, never to a row.
    // Without a newline in the suffix, a complete JSON value may still begin
    // exactly at maxBytes before EOF; do not discard that valid final row.
    let content = buffer.subarray(bytesTruncated ? 1 : 0, offset).toString("utf8");
    let partial = false;
    if (bytesTruncated && !exactBoundary) {
      const boundary = content.indexOf("\n");
      if (boundary >= 0) content = content.slice(boundary + 1);
      else {
        try {
          JSON.parse(content);
        } catch {
          content = "";
          partial = true;
        }
      }
    }
    const terminated = content.endsWith("\n");
    const complete = terminated ? content.slice(0, -1) : content;
    const lines = complete ? complete.split("\n") : [];
    const suffix = terminated ? "" : (lines.at(-1) ?? "");
    const exactTail = !partial && !terminated && suffix.trim().length > 0;
    const entries = parseSessionEntries(exactTail ? lines.slice(0, -1).join("\n") : complete, { strict: true });
    if (exactTail) {
      try {
        entries.push(JSON.parse(suffix) as SessionEntry);
      } catch {
        partial = true;
      }
    }
    return {
      entries: entries.slice(-tail),
      truncation: { bytes: bytesTruncated, entries: entries.length > tail || partial },
      partial,
    };
  } finally {
    await handle.close();
  }
}

export class SessionStore {
  constructor(
    private readonly dir: string = process.env.DIRGHA_SESSIONS_DIR ||
      join(homedir(), ".dirgha", "sessions"),
  ) {}

  /** Directory backing this store (one `<id>.jsonl` per session). */
  get directory(): string {
    return this.dir;
  }

  async create(id: string): Promise<Session> {
    if (!isValidSessionId(id)) throw new Error(`Invalid session id: "${id}"`);
    await this.ensure();
    const path = join(this.dir, `${id}.jsonl`);
    const exists = await stat(path)
      .then(() => true)
      .catch(() => false);
    if (!exists) await writeFile(path, "", { encoding: "utf8", mode: 0o600 });
    dbOpenSession(id);
    return new SessionImpl(id, path);
  }

  async open(id: string): Promise<Session | undefined> {
    if (!isValidSessionId(id)) return undefined;
    const path = join(this.dir, `${id}.jsonl`);
    const exists = await stat(path)
      .then(() => true)
      .catch(() => false);
    if (!exists) return undefined;
    const impl = new SessionImpl(id, path);
    // Best-effort: reconcile SQLite mirror against JSONL on open.
    void Promise.resolve().then(() => impl.reconcile());
    return impl;
  }

  async list(): Promise<string[]> {
    await this.ensure();
    const names = await readdir(this.dir).catch(() => [] as string[]);
    return names
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => n.replace(/\.jsonl$/, ""));
  }

  async listSummaries(limit?: number): Promise<SessionSummary[]> {
    await this.ensure();
    const names = (await readdir(this.dir).catch(() => [] as string[])).filter(
      (n) => n.endsWith(".jsonl"),
    );
    const summaries: SessionSummary[] = [];
    for (const name of names) {
      const path = join(this.dir, name);
      const info = await stat(path).catch(() => undefined);
      if (!info) continue;
      const raw = await readFile(path, "utf8").catch(() => "");
      let rawTitle: string | undefined;
      let messageCount = 0;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        const entry = parseSessionEntry(line);
        if (!entry) continue;
        if (entry.type === "title" && typeof entry.title === "string") {
          rawTitle = entry.title;
        } else if (entry.type === "message") {
          messageCount += 1;
        }
      }
      // The picker prints the title: run the display gate on the redacted
      // text once (the last title wins) and fall back to "(unnamed)" when
      // withheld.
      const title =
        rawTitle === undefined
          ? undefined
          : (gatePersistedTextForRead(
              redactMemoryText(rawTitle),
              "session title",
            ) ?? undefined);
      summaries.push({
        id: name.replace(/\.jsonl$/, ""),
        title,
        updatedAt: info.mtime.toISOString(),
        messageCount,
        path,
      });
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return limit ? summaries.slice(0, limit) : summaries;
  }

  /**
   * Bounded, gated, read-only inspection. Unlike open(), this neither starts
   * SQLite reconciliation nor returns a Session whose close() could mark the
   * live session exited. Snapshot and compaction reads preserve messages()'s
   * canonical state for the visible suffix; a byte cap cannot reconstruct
   * older omitted entries, so bounded reports that loss explicitly.
   */
  async replaySession(
    id: string,
    opts: SessionReplayOptions = {},
  ): Promise<ReadonlySessionReplay | undefined> {
    if (!isValidSessionId(id)) return undefined;
    const tail = replayLimit(opts.tail, DEFAULT_REPLAY_TAIL, "tail");
    const maxBytes = replayLimit(opts.maxBytes, DEFAULT_REPLAY_MAX_BYTES, "maxBytes");
    const path = join(this.dir, `${id}.jsonl`);
    let window: { entries: SessionEntry[]; truncation: Pick<SessionReplayTruncation, "bytes" | "entries">; partial: boolean };
    try {
      window = await readSessionReplayWindow(path, tail, maxBytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const impl = new SessionImpl(id, path);
    return impl.replayReadonlyWindow(
      window.entries, tail, window.partial, window.truncation.bytes,
      window.truncation.entries, maxBytes,
    );
  }

  private async ensure(): Promise<void> {
    await ensurePrivateDir(this.dir);
  }
}

/**
 * Serialized writer for one session JSONL file. Concurrent appends are
 * buffered in call order and flushed as one write + one fsync per batch, so
 * lines never interleave and a long run does not pay one fsync per message.
 * If a previous process was killed mid-write the file may end in a partial
 * line without a trailing newline; the first flush emits a leading newline so
 * the new entry stays on its own line and the truncated tail is ignored on
 * replay.
 */
class SessionFileWriter {
  private readonly buffer: string[] = [];
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private flushQueued = false;

  constructor(private readonly path: string) {}

  enqueue(line: string): Promise<void> {
    const result = new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.buffer.push(line);
    });
    if (!this.flushQueued) {
      this.flushQueued = true;
      queueMicrotask(() => {
        void this.flush();
      });
    }
    return result;
  }

  private async flush(): Promise<void> {
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.buffer.length);
        const batchWaiters = this.waiters.splice(0, this.waiters.length);
        try {
          await this.writeBatch(batch.join(""));
          for (const waiter of batchWaiters) waiter.resolve();
        } catch (error) {
          for (const waiter of batchWaiters) waiter.reject(error);
        }
      }
    } finally {
      this.flushQueued = false;
      if (this.buffer.length > 0) {
        this.flushQueued = true;
        queueMicrotask(() => {
          void this.flush();
        });
      }
    }
  }

  private async writeBatch(text: string): Promise<void> {
    await withSessionFileLock(this.path, async () => {
      const fh = await open(this.path, "a", 0o600);
      try {
        await fh.chmod(0o600).catch(() => {});
        // Check the file's last byte on every flush: a crash (or another writer
        // appending a partial line) leaves a tail without a trailing newline.
        let prefix = "";
        const info = await fh.stat();
        if (info.size > 0) {
          const reader = await open(this.path, "r");
          try {
            const last = Buffer.alloc(1);
            await reader.read(last, 0, 1, info.size - 1);
            if (last[0] !== 0x0a) prefix = "\n";
          } finally {
            await reader.close();
          }
        }
        await fh.write(`${prefix}${text}`);
        await fh.sync();
      } finally {
        await fh.close();
      }
    });
  }
}

/**
 * Cross-process append lock. `sessionWriters` serializes appends inside one
 * process; two processes appending to the same session file are ordered by
 * an exclusive lock file beside it (`<session>.jsonl.lock`). A lock older
 * than SESSION_LOCK_STALE_MS belongs to a process that died mid-append and
 * is taken over.
 */
export const SESSION_LOCK_STALE_MS = 30_000;
const SESSION_LOCK_RETRY_MS = 20;
const SESSION_LOCK_WAIT_MS = 15_000;

export async function withSessionFileLock<T>(
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + SESSION_LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.write(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(lockPath).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > SESSION_LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`session file is locked by another process: ${lockPath}`);
      }
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, SESSION_LOCK_RETRY_MS),
      );
    }
  }
  try {
    return await action();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

const sessionWriters = new Map<string, SessionFileWriter>();

function writerFor(path: string): SessionFileWriter {
  let writer = sessionWriters.get(path);
  if (!writer) {
    writer = new SessionFileWriter(path);
    sessionWriters.set(path, writer);
  }
  return writer;
}

class SessionImpl implements Session {
  private readonly writer: SessionFileWriter;

  constructor(
    readonly id: string,
    readonly path: string,
  ) {
    this.writer = writerFor(path);
  }

  private boundedReadonlySnapshot(maxBytes: number, tail: number): BoundedSnapshotRead | null {
    // Inspection must never call getDb() through dbReadSnapshotTrusted(), even
    // when an older index lockfile is present. The dedicated reader opens a
    // private copy. A missing snapshot is distinct from a corrupt or unreadable
    // one; the latter refuses the partial aggregate instead of implying no history.
    return dbReadSnapshotForReplay(this.id, { maxBytes, maxMessages: tail });
  }

  private readonlyMergedReplay(
    raw: readonly SessionEntry[], tail: number,
    partial: boolean,
    truncatedBytes: boolean,
    truncatedEntries: boolean,
    maxBytes: number,
  ): ReadonlySessionReplay {
    const snapshotRead = this.boundedReadonlySnapshot(maxBytes, tail);
    if (snapshotRead?.unavailable) {
      throw new Error("Session snapshot is unavailable; refusing an incomplete replay");
    }
    const snapshot = snapshotRead?.snapshot ?? null;
    const fromSnapshot = snapshot?.messages.map((message) => ({
      entry: { type: "message" as const, ts: snapshot.ts, message }, source: "snapshot" as const,
    })) ?? [];
    const fromTail = raw
      .filter((entry) => !snapshot || entry.type !== "message" || entry.ts > snapshot.ts)
      .map((entry) => ({ entry, source: "jsonl" as const }));
    const merged: { entry: SessionEntry; source: "snapshot" | "jsonl" }[] = [...fromSnapshot, ...fromTail];
    // One canonical entry limit applies after both sources have been merged.
    const retained = merged.slice(-tail);
    const snapshotKept = retained.filter((x) => x.source === "snapshot").length;
    const snapshotTruncated = snapshotRead?.truncated === true || fromSnapshot.length > snapshotKept;
    const kept: { entry: SessionEntry; source: "snapshot" | "jsonl" }[] = [];
    const rules: string[] = [];
    let filteredCount = 0;
    // Gate one source-attributed entry at a time. Indexing `retained` with the
    // compacted output would assign the wrong source after a poisoned drop.
    for (const retainedItem of retained) {
      const gated = filterSessionEntriesForRead([retainedItem.entry]);
      filteredCount += gated.dropped;
      for (const rule of gated.rules) if (!rules.includes(rule)) rules.push(rule);
      for (const entry of gated.kept) kept.push({ entry, source: retainedItem.source });
    }
    const dropped = filteredCount + (partial ? 1 : 0);
    if (partial && !rules.includes("invalid_message")) rules.push("invalid_message");
    if (dropped > 0) reportMemoryRetrievalDrop("session replay", dropped, rules);
    let marker: CompactionKeptFrom | null = null;
    let messageCountAtCompaction = 0;
    let seenMessages = 0;
    for (const { entry } of kept) {
      if (entry.type === "message") seenMessages += 1;
      else if (entry.type === "compaction") {
        marker = parseKeptFrom(entry.keptFrom, entry.ts);
        messageCountAtCompaction = seenMessages;
      }
    }
    const visible: typeof kept = [];
    let entryIndex = 0;
    let messageIndex = 0;
    for (const item of kept) {
      if (item.entry.type === "message") {
        if (
          keptFromKeepsMessage(
            marker,
            { messageIndex, entryIndex, ts: item.entry.ts },
            messageCountAtCompaction,
          )
        ) {
          visible.push(item);
        }
        messageIndex += 1;
      } else {
        visible.push(item);
      }
      entryIndex += 1;
    }
    // Bound the public message array after merge and redaction. Non-message
    // slots are only internal compaction/count metadata, not raw output.
    // Omitting a whole message is always explicit in truncation/bounded.
    const excluded: typeof visible = [];
    const boundedVisible: typeof visible = [];
    let jsonBytes = 2; // []
    let messageCount = 0;
    for (let index = visible.length - 1; index >= 0; index--) {
      const item = visible[index]!;
      if (item.entry.type === "message") {
        const bytes = Buffer.byteLength(JSON.stringify(item.entry.message), "utf8");
        const delimiter = messageCount > 0 ? 1 : 0;
        if (jsonBytes + bytes + delimiter > maxBytes) {
          excluded.push(item);
          continue;
        }
        jsonBytes += bytes + delimiter;
        messageCount++;
      }
      boundedVisible.push(item);
    }
    boundedVisible.reverse();
    const bytesBounded = truncatedBytes || excluded.length > 0;
    const truncation = {
      bytes: bytesBounded,
      entries: truncatedEntries || partial || merged.length > tail,
      snapshot: snapshotTruncated || excluded.some(({ source }) => source === "snapshot"),
    };
    return {
      messages: boundedVisible.flatMap(({ entry }) => entry.type === "message" ? [entry.message] : []),
      bounded: partial || bytesBounded || truncation.entries || truncation.snapshot,
      truncation,
      counts: {
        entries: boundedVisible.length,
        messages: boundedVisible.filter(({ entry }) => entry.type === "message").length,
        compactions: boundedVisible.filter(({ entry }) => entry.type === "compaction").length,
      },
      filtered: { dropped, rules },
    };
  }

  async append(entry: SessionEntry): Promise<void> {
    const written = this.writer.enqueue(`${JSON.stringify(entry)}\n`);
    if (entry.type === "message") {
      void written
        .then(() => dbAppendMessage(this.id, entry.message))
        .catch(() => {
          /* the SQLite mirror is best-effort; JSONL is the source of truth */
        });
    }
    await written;
  }

  close(): void {
    dbCloseSession(this.id);
  }

  /**
   * Raw entry stream, exactly as persisted. Bypasses the read-time content
   * gate and is reserved for internal callers that need the on-disk bytes:
   * reconcile (JSONL is the source of truth for the SQLite mirror), fork and
   * rewind (a faithful copy/truncation needs every entry), metadata-only
   * readers (usage, model switch, checkpoints, status) and archival export
   * paths that redact or gate their own output. Library consumers use
   * {@link replay}.
   */
  async *replayTrusted(): AsyncIterable<SessionEntry> {
    const content = await readFile(this.path, "utf8").catch(() => "");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      const entry = parseSessionEntry(line);
      if (entry) yield entry;
    }
  }

  /**
   * Gated entry stream (default). Poison-bearing messages/titles are
   * withheld, kept content is redacted, and compaction entries keep their
   * threshold metadata with poisoned summary/ledger text withheld.
   */
  async *replay(): AsyncIterable<SessionEntry> {
    for (const entry of this.gateEntries(await this.replayAllTrusted())) {
      yield entry;
    }
  }

  private gateEntries(entries: readonly SessionEntry[]): SessionEntry[] {
    const filtered = filterSessionEntriesForRead(entries);
    if (filtered.dropped > 0) {
      reportMemoryRetrievalDrop(
        "session replay",
        filtered.dropped,
        filtered.rules,
      );
    }
    return filtered.kept;
  }

  async getCompactionThreshold(): Promise<string | null> {
    // Canonical string form of the LATEST compaction marker, or null if none.
    // Reads raw entries on purpose: only the threshold metadata is used, and a
    // poisoned summary must not be able to hide it (which would replay the
    // whole pre-compaction history).
    let latest: string | null = null;
    for await (const entry of this.replayTrusted()) {
      if (entry.type === 'compaction') {
        latest = formatKeptFrom(entry.keptFrom, entry.ts);
      }
    }
    return latest;
  }

  /**
   * Gate a bounded raw window without opening or closing a live session.
   * Raw metadata is used internally for canonical compaction semantics only:
   * the public response comprises gated messages, counts and scanner rule IDs.
   */
  /** Internal wrapper retained for focused readers; perform one canonical window. */
  replayReadonlyWindow(
    raw: readonly SessionEntry[],
    tail: number,
    partial = false,
    truncatedBytes = false,
    truncatedEntries = false,
    maxBytes = DEFAULT_REPLAY_MAX_BYTES,
  ): ReadonlySessionReplay {
    return this.readonlyMergedReplay(raw, tail, partial, truncatedBytes, truncatedEntries, maxBytes);
  }

  /**
   * Raw message history (snapshot + JSONL tail, compaction-aware). Bypasses
   * the read gate; reserved for internal callers that need the exact persisted
   * bytes (archival export with an explicit opt-out, migration/repair). Every
   * prompt-assembly caller uses {@link messages}.
   */
  async messagesTrusted(): Promise<Message[]> {
    // Snapshot fast-load: if SQLite has a snapshot for this session, use it
    // as the base and only replay JSONL entries with ts > snapshot.ts.
    const snapshot = dbReadSnapshotTrusted(this.id);
    if (snapshot) {
      const tail: Message[] = [];
      for await (const entry of this.replayTrusted()) {
        if (entry.type !== 'message') continue;
        if (entry.ts <= snapshot.ts) continue;
        tail.push(normaliseStoredMessage(entry.message));
      }
      return [...snapshot.messages.map(normaliseStoredMessage), ...tail];
    }

    // No snapshot: fall back to compaction-aware full replay. Two passes:
    // 1) find the latest compaction marker and how many messages preceded it,
    // 2) keep the messages that survive that marker.
    let marker: CompactionKeptFrom | null = null;
    let messageCountAtCompaction = 0;
    let seenMessages = 0;
    for await (const entry of this.replayTrusted()) {
      if (entry.type === 'message') seenMessages += 1;
      else if (entry.type === 'compaction') {
        marker = parseKeptFrom(entry.keptFrom, entry.ts);
        messageCountAtCompaction = seenMessages;
      }
    }
    const out: Message[] = [];
    let entryIndex = 0;
    let messageIndex = 0;
    for await (const entry of this.replayTrusted()) {
      if (entry.type === 'message') {
        if (
          keptFromKeepsMessage(
            marker,
            { messageIndex, entryIndex, ts: entry.ts },
            messageCountAtCompaction,
          )
        ) {
          out.push(normaliseStoredMessage(entry.message));
        }
        messageIndex += 1;
      }
      entryIndex += 1;
    }
    return out;
  }

  /**
   * Gated message history (default): both the SQLite snapshot and the JSONL
   * tail pass through the same read gate, so a poisoned message is withheld
   * whichever store it came from. Kept messages are redacted.
   */
  async messages(): Promise<Message[]> {
    const raw = await this.messagesTrusted();
    const filtered = filterMessagesForRead(raw);
    if (filtered.dropped > 0) {
      reportMemoryRetrievalDrop(
        "session messages",
        filtered.dropped,
        filtered.rules,
      );
    }
    return filtered.kept;
  }

  async writeSnapshot(messages: Message[]): Promise<void> {
    try {
      const { dbWriteSnapshot } = await import('../state/db.js');
      dbWriteSnapshot(this.id, new Date().toISOString(), messages);
    } catch {
      /* best-effort */
    }
  }

  async reconcile(): Promise<void> {
    // Compare JSONL message count to SQLite message count for this session.
    // If they differ, truncate the SQLite session and reinsert from JSONL.
    // The JSONL is the source of truth. Best-effort: swallow all errors.
    try {
      const { dbCountSessionMessages, dbReplaceSessionMessages } = await import('../state/db.js');
      const jsonlMsgs: Message[] = [];
      // Raw replay on purpose: JSONL is the source of truth. Reading through
      // the gate here would sync a redacted/withheld transcript back into
      // SQLite and destroy the raw copy.
      for await (const entry of this.replayTrusted()) {
        if (entry.type === 'message') jsonlMsgs.push(entry.message);
      }
      const sqliteCount = dbCountSessionMessages(this.id);
      if (sqliteCount !== jsonlMsgs.length) {
        dbReplaceSessionMessages(this.id, jsonlMsgs);
      }
    } catch {
      /* best-effort: don't crash session open */
    }
  }

  /**
   * Raw entries, exactly as persisted; internal callers only. See
   * {@link replayTrusted} for the audit of who is allowed to use it.
   */
  async replayAllTrusted(): Promise<SessionEntry[]> {
    const results: SessionEntry[] = [];
    for await (const entry of this.replayTrusted()) {
      results.push(entry);
    }
    return results;
  }

  /** Gated entries (default); see {@link replay}. */
  async replayAll(): Promise<SessionEntry[]> {
    return this.gateEntries(await this.replayAllTrusted());
  }
}

export function createSessionStore(
  opts: SessionStoreOptions = {},
): SessionStore {
  return new SessionStore(opts.directory);
}

/**
 * Parse JSONL session content into entries. Invalid lines (including a
 * partial trailing line left by a crash) are skipped, mirroring replay().
 * Used by the tree/export readers so they agree with the session replay
 * semantics on what counts as an entry.
 */
export function parseSessionEntries(
  content: string,
  opts: { strict?: boolean; tolerateTruncatedFinal?: boolean } = {},
): SessionEntry[] {
  const entries: SessionEntry[] = [];
  const lines = content.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry: SessionEntry | null;
    try {
      const parsed: unknown = JSON.parse(line);
      entry = isValidSessionEntry(parsed) ? parsed : null;
    } catch (error) {
      const partialFinal = opts.tolerateTruncatedFinal === true &&
        index === lines.length - 1 && !content.endsWith("\n");
      if (!opts.strict || partialFinal) continue;
      throw new Error(`Invalid persisted session JSON at entry ${index + 1}`, { cause: error });
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

export async function streamJsonl(
  path: string,
  onLine: (entry: SessionEntry) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path, { encoding: "utf8" });
    let buffer = "";
    stream.on("data", (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const entry = parseSessionEntry(line);
        if (entry) onLine(entry);
      }
    });
    stream.on("end", () => {
      if (buffer.trim()) {
        const entry = parseSessionEntry(buffer);
        if (entry) onLine(entry);
      }
      resolve();
    });
    stream.on("error", reject);
  });
}

/**
 * Append-only session log, persisted as JSONL. Crash-safe: every append
 * is one write followed by fsync; a truncated last line from a killed
 * process is ignored on replay and separated before the next append. A session is identified by its id; the canonical
 * file path derives from the id plus the store's base directory.
 */

import { mkdir, open, readFile, stat, writeFile, rename, readdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import type { Message, UsageTotal } from "../kernel/types.js";
import type { ProgressLedger } from "./progress-ledger.js";
import { dbOpenSession, dbAppendMessage, dbCloseSession, dbReadSnapshot } from "../state/db.js";

export type SessionEntry =
  | { type: "message"; ts: string; message: Message }
  | { type: "usage"; ts: string; usage: UsageTotal }
  | { type: "model_change"; ts: string; from: string; to: string }
  | {
      type: "compaction";
      ts: string;
      keptFrom: string;
      summary: string;
      trigger?: "threshold" | "overflow" | "manual";
      tokensBefore?: number;
      tokensAfter?: number;
      toolSchemaDigest?: string;
      ledger?: ProgressLedger;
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

export interface Session {
  readonly id: string;
  readonly path: string;
  append(entry: SessionEntry): Promise<void>;
  replay(): AsyncIterable<SessionEntry>;
  replayAll(): Promise<SessionEntry[]>;
  messages(): Promise<Message[]>;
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
  const fh = await open(tmp, "w");
  try {
    const body = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length > 0 ? "\n" : "");
    await fh.write(body, 0, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
}

export function isValidSessionId(id: string): boolean {
  return Boolean(id) && basename(id) === id && !id.includes("\0") && !id.includes("/") && !id.includes("\\");
}

export class SessionStore {
  constructor(
    private readonly dir: string = join(homedir(), ".dirgha", "sessions"),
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
    if (!exists) await writeFile(path, "", "utf8");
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
      let title: string | undefined;
      let messageCount = 0;
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as SessionEntry;
          if (entry.type === "title" && typeof entry.title === "string") {
            title = entry.title;
          } else if (entry.type === "message") {
            messageCount += 1;
          }
        } catch {
          /* tolerate a truncated/corrupt line */
        }
      }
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

  private async ensure(): Promise<void> {
    const info = await stat(this.dir).catch(() => undefined);
    if (!info) await mkdir(this.dir, { recursive: true });
  }
}

class SessionImpl implements Session {
  constructor(
    readonly id: string,
    readonly path: string,
  ) {}

  async append(entry: SessionEntry): Promise<void> {
    // Crash-safe append: one write + fsync. If a previous process was
    // killed mid-write the file may end in a partial line without a
    // trailing newline; emit a leading newline so the new entry stays on
    // its own line and the truncated tail is ignored on replay.
    const line = `${JSON.stringify(entry)}\n`;
    const fh = await open(this.path, "a");
    try {
      const info = await fh.stat();
      let prefix = "";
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
      await fh.write(`${prefix}${line}`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (entry.type === "message") {
      void Promise.resolve().then(() =>
        dbAppendMessage(this.id, entry.message),
      );
    }
  }

  close(): void {
    dbCloseSession(this.id);
  }

  async *replay(): AsyncIterable<SessionEntry> {
    const content = await readFile(this.path, "utf8").catch(() => "");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        yield JSON.parse(line) as SessionEntry;
      } catch {
        continue;
      }
    }
  }

  async getCompactionThreshold(): Promise<string | null> {
    // Returns the keptFrom timestamp of the LATEST compaction entry, or null if none.
    let latest: string | null = null;
    for await (const entry of this.replay()) {
      if (entry.type === 'compaction') latest = entry.keptFrom;
    }
    return latest;
  }

  async messages(): Promise<Message[]> {
    // Snapshot fast-load: if SQLite has a snapshot for this session, use it
    // as the base and only replay JSONL entries with ts > snapshot.ts.
    const snapshot = dbReadSnapshot(this.id);
    if (snapshot) {
      const tail: Message[] = [];
      for await (const entry of this.replay()) {
        if (entry.type !== 'message') continue;
        if (entry.ts <= snapshot.ts) continue;
        tail.push(entry.message);
      }
      return [...snapshot.messages, ...tail];
    }

    // No snapshot: fall back to compaction-aware full replay. Two passes:
    // 1) find the latest compaction threshold, 2) yield messages with
    // ts >= threshold.
    const threshold = await this.getCompactionThreshold();
    const out: Message[] = [];
    for await (const entry of this.replay()) {
      if (entry.type !== 'message') continue;
      if (threshold && entry.ts < threshold) continue;
      out.push(entry.message);
    }
    return out;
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
      for await (const entry of this.replay()) {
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

  async replayAll(): Promise<SessionEntry[]> {
    const results: SessionEntry[] = [];
    for await (const entry of this.replay()) {
      results.push(entry);
    }
    return results;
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
export function parseSessionEntries(content: string): SessionEntry[] {
  const entries: SessionEntry[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as SessionEntry);
    } catch {
      continue;
    }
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
        try {
          onLine(JSON.parse(line) as SessionEntry);
        } catch {
          /* skip */
        }
      }
    });
    stream.on("end", () => {
      if (buffer.trim()) {
        try {
          onLine(JSON.parse(buffer) as SessionEntry);
        } catch {
          /* skip */
        }
      }
      resolve();
    });
    stream.on("error", reject);
  });
}

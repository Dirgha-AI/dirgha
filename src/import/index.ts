/**
 * `dirgha import` — bring a session that another agent already ran on this
 * machine into a Dirgha-readable thread document.
 *
 * Read-only by construction: the source is opened, never written, and no
 * credential or auth file is ever consulted. The only files this module touches
 * are the session stores named below, and only the ones the caller selects.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { parseClaudeSession, parseCodexSession, parseOpencodeSession } from "./agents.js";
import type { ImportAgent, ImportedThread } from "./document.js";

export * from "./document.js";
export * from "./config.js";

/** A single session larger than this is refused, not truncated: a half transcript lies. */
export const MAX_SESSION_BYTES = 64 * 1024 * 1024;

export const AGENT_STORES: Record<ImportAgent, (home?: string) => string> = {
  "claude-code": (home = homedir()) => join(home, ".claude", "projects"),
  codex: (home = homedir()) => join(home, ".codex", "sessions"),
  opencode: (home = homedir()) => join(home, ".local", "share", "opencode", "opencode.db"),
};

export interface SessionRef {
  agent: ImportAgent;
  sessionId: string;
  path: string;
  updatedAt: string | null;
  bytes: number;
}

function filesUnder(root: string, match: (name: string) => boolean, depth = 0): string[] {
  if (depth > 6) return [];
  const found: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path, match, depth + 1));
    else if (entry.isFile() && match(entry.name)) found.push(path);
  }
  return found;
}

function byNewest(a: { path: string }, b: { path: string }): number {
  try {
    return statSync(b.path).mtimeMs - statSync(a.path).mtimeMs;
  } catch {
    return 0;
  }
}

/** What can be imported, newest first, without reading any session body. */
export function discoverSessions(agent: ImportAgent, path?: string, home?: string): SessionRef[] {
  const root = path ?? AGENT_STORES[agent](home);
  if (agent === "opencode") {
    if (!existsSync(root)) return [];
    return listOpencodeSessions(root);
  }
  const isFile = existsSync(root) && statSync(root).isFile();
  const files = isFile
    ? [root]
    : agent === "claude-code"
      ? filesUnder(root, (name) => name.endsWith(".jsonl"))
      : filesUnder(root, (name) => name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));
  return files.sort((a, b) => byNewest({ path: a }, { path: b })).map((file) => ({
    agent,
    sessionId: sessionIdFromPath(agent, file),
    path: file,
    updatedAt: new Date(statSync(file).mtimeMs).toISOString(),
    bytes: statSync(file).size,
  }));
}

function sessionIdFromPath(agent: ImportAgent, path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  if (agent === "claude-code") return name.replace(/\.jsonl$/i, "");
  return /rollout-.*-([0-9a-f-]{36})/i.exec(name)?.[1] ?? name.replace(/\.jsonl(\.zst)?$/i, "");
}

function listOpencodeSessions(dbPath: string): SessionRef[] {
  // Loaded here rather than at module scope: node:sqlite is experimental, and importing it
  // eagerly made every CLI command print "ExperimentalWarning: SQLite is an experimental
  // feature" even when it never opened a database.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // OpenCode 1.19+ renamed `session_v2` to `session`; support both stores.
    const legacy = Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").get());
    const rows = db
      .prepare(`SELECT id,title,time_updated FROM ${legacy ? "session_v2" : "session"} ORDER BY time_updated DESC`)
      .all() as { id: string; title: string | null; time_updated: number | null }[];
    return rows.map((row) => ({
      agent: "opencode" as const,
      sessionId: String(row.id),
      path: dbPath,
      updatedAt: row.time_updated ? new Date(Number(row.time_updated)).toISOString() : null,
      bytes: 0,
    }));
  } finally {
    db.close();
  }
}

export interface ImportOptions {
  agent: ImportAgent;
  /** A session file, a store directory/database, or omitted for the default store. */
  path?: string;
  /** Pick one session by id instead of the newest. */
  session?: string;
  home?: string;
  maxBytes?: number;
}

export function importSession(options: ImportOptions): ImportedThread {
  const limit = options.maxBytes ?? MAX_SESSION_BYTES;
  if (options.agent === "opencode") {
    const dbPath = options.path ?? AGENT_STORES.opencode(options.home);
    const bytes = statSync(dbPath).size;
    if (bytes > limit) {
      throw new Error(
        `opencode session store is ${(bytes / 1024 / 1024).toFixed(1)} MiB, over the ${(limit / 1024 / 1024).toFixed(0)} MiB limit; import a smaller session or raise --max-bytes`,
      );
    }
    return parseOpencodeSession(dbPath, options.session);
  }

  const sessions = discoverSessions(options.agent, options.path, options.home);
  const want = options.session;
  const chosen = want
    ? sessions.find((session) => session.sessionId === want || session.path.includes(want))
    : sessions[0];
  if (!chosen) {
    throw new Error(
      sessions.length === 0
        ? `no ${options.agent} sessions found under ${options.path ?? AGENT_STORES[options.agent](options.home)}`
        : `no ${options.agent} session matches ${options.session}`,
    );
  }
  if (chosen.bytes > limit) {
    throw new Error(
      `${chosen.agent} session ${chosen.sessionId} is ${(chosen.bytes / 1024 / 1024).toFixed(1)} MiB, over the ${(limit / 1024 / 1024).toFixed(0)} MiB limit; import a smaller session or raise --max-bytes`,
    );
  }
  if (options.agent === "claude-code") return parseClaudeSession(readFileSync(chosen.path, "utf8"), chosen.path);
  return parseCodexSession(readFileSync(chosen.path), chosen.path);
}

/** Serialize a document the same way every run, so two runs compare byte for byte. */
export function renderImportedThread(thread: ImportedThread): string {
  return `${JSON.stringify(thread, null, 2)}\n`;
}

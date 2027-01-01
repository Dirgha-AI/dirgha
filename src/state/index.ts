/**
 * Unified state index. Maintains ~/.dirgha/state-index.json that
 * cross-references sessions, checkpoints, and cron jobs by session ID.
 * All writes are atomic (write to tmp, rename).
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  buildSessionTree,
  limitSessionTree,
  type SessionKind,
  type SessionTreeNode,
} from './session-tree.js';

const STATE_DIR = join(homedir(), '.dirgha');
const INDEX_PATH = join(STATE_DIR, 'state-index.json');

export interface StateEntry {
  sessionId: string;
  startedAt: string; // ISO timestamp
  model?: string;
  title?: string;    // Human-readable name, auto-set from [session-title] or /session rename
  checkpointIds: string[];
  cronJobIds: string[];
  endedAt?: string;
  // Nested-session links: a subagent/branch/compaction session points at the
  // session that spawned it. Absent = top-level session. The session tree
  // renderer groups children under their parent.
  parentSessionId?: string;
  kind?: SessionKind;
}

export interface StateIndex {
  version: 1;
  sessions: Record<string, StateEntry>;
}

async function readIndex(): Promise<StateIndex> {
  try {
    const raw = await readFile(INDEX_PATH, 'utf8');
    return JSON.parse(raw) as StateIndex;
  } catch {
    return { version: 1, sessions: {} };
  }
}

async function writeIndex(index: StateIndex): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  // Write to a tmp file in the SAME directory as INDEX_PATH so that the
  // subsequent rename(2) is within one filesystem. Writing to os.tmpdir()
  // would cause an EXDEV error on Linux when /tmp is a tmpfs while ~/.dirgha
  // is on the root filesystem.
  const tmp = join(STATE_DIR, `.dirgha-state-${randomUUID()}.tmp`);
  await writeFile(tmp, JSON.stringify(index, null, 2), 'utf8');
  await rename(tmp, INDEX_PATH);
}

export async function renameSession(sessionId: string, title: string): Promise<boolean> {
  try {
    const index = await readIndex();
    if (!index.sessions[sessionId]) return false;
    index.sessions[sessionId].title = title;
    await writeIndex(index);
    return true;
  } catch {
    return false;
  }
}

export async function registerSession(sessionId: string, model?: string): Promise<void> {
  try {
    const index = await readIndex();
    if (!index.sessions[sessionId]) {
      index.sessions[sessionId] = {
        sessionId,
        startedAt: new Date().toISOString(),
        model,
        checkpointIds: [],
        cronJobIds: [],
      };
      await writeIndex(index);
    }
  } catch {
    // Never throw — state index is best-effort
  }
}

export async function registerCheckpoint(sessionId: string, checkpointId: string): Promise<void> {
  try {
    const index = await readIndex();
    if (!index.sessions[sessionId]) {
      index.sessions[sessionId] = {
        sessionId,
        startedAt: new Date().toISOString(),
        checkpointIds: [],
        cronJobIds: [],
      };
    }
    if (!index.sessions[sessionId].checkpointIds.includes(checkpointId)) {
      index.sessions[sessionId].checkpointIds.push(checkpointId);
      await writeIndex(index);
    }
  } catch {
    // Never throw — state index is best-effort
  }
}

export async function registerCronJob(sessionId: string | undefined, jobId: string): Promise<void> {
  if (!sessionId) return;
  try {
    const index = await readIndex();
    if (!index.sessions[sessionId]) {
      index.sessions[sessionId] = {
        sessionId,
        startedAt: new Date().toISOString(),
        checkpointIds: [],
        cronJobIds: [],
      };
    }
    if (!index.sessions[sessionId].cronJobIds.includes(jobId)) {
      index.sessions[sessionId].cronJobIds.push(jobId);
      await writeIndex(index);
    }
  } catch {
    // Never throw — state index is best-effort
  }
}

export async function closeSession(sessionId: string): Promise<void> {
  try {
    const index = await readIndex();
    if (index.sessions[sessionId]) {
      index.sessions[sessionId].endedAt = new Date().toISOString();
      await writeIndex(index);
    }
  } catch {
    // Never throw — state index is best-effort
  }
}

export async function unregisterSession(sessionId: string): Promise<boolean> {
  try {
    const index = await readIndex();
    if (!index.sessions[sessionId]) return false;
    delete index.sessions[sessionId];
    await writeIndex(index);
    return true;
  } catch {
    return false;
  }
}

export async function querySession(sessionId: string): Promise<StateEntry | null> {
  try {
    const index = await readIndex();
    return index.sessions[sessionId] ?? null;
  } catch {
    return null;
  }
}

export async function listSessions(limit = 20): Promise<StateEntry[]> {
  try {
    const index = await readIndex();
    return Object.values(index.sessions)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Persist a parent→child session link. Returns false when either session is
 * unknown, the ids match, or the link would create a cycle.
 */
export async function linkSession(
  childSessionId: string,
  parentSessionId: string,
  kind: SessionKind = 'subagent',
): Promise<boolean> {
  if (childSessionId === parentSessionId) return false;
  try {
    const index = await readIndex();
    const child = index.sessions[childSessionId];
    if (!child || !index.sessions[parentSessionId]) return false;
    // Reject cycles: walking up from the parent must never reach the child.
    let cursor: string | undefined = parentSessionId;
    const seen = new Set<string>();
    while (cursor !== undefined && !seen.has(cursor)) {
      if (cursor === childSessionId) return false;
      seen.add(cursor);
      cursor = index.sessions[cursor]?.parentSessionId;
    }
    child.parentSessionId = parentSessionId;
    child.kind = kind;
    await writeIndex(index);
    return true;
  } catch {
    return false;
  }
}

/** Register a session and, in one call, link it under its parent. */
export async function registerChildSession(
  childSessionId: string,
  parentSessionId: string,
  kind: SessionKind = 'subagent',
  model?: string,
): Promise<boolean> {
  await registerSession(childSessionId, model);
  return linkSession(childSessionId, parentSessionId, kind);
}

/**
 * Recent sessions grouped as a tree (roots newest-first, `limit` roots with
 * all descendants included). Used by `/sessions`, `/session list` and
 * `dirgha state`.
 */
export async function listSessionTree(
  limit = 20,
): Promise<SessionTreeNode[]> {
  const entries = await listSessions(Number.MAX_SAFE_INTEGER);
  return limitSessionTree(buildSessionTree(entries), limit);
}

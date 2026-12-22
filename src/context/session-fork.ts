/**
 * Session fork / clone / rename helpers.
 *
 * Fork creates a new append-only session log that copies the parent's
 * transcript, records a `branch` entry pointing at the parent id, and
 * optionally names the child. Clone copies the transcript without the
 * parent link. In both cases the parent JSONL is only ever read, never
 * modified.
 */

import { randomUUID } from "node:crypto";
import { renameSession as renameInStateIndex } from "../state/index.js";
import {
  atomicWriteSessionLog,
  isValidSessionId,
  type Session,
  type SessionEntry,
  type SessionStore,
} from "./session.js";

export type SessionCopyMode = "fork" | "clone";

export interface SessionCopyOptions {
  store: SessionStore;
  parentId: string;
  name?: string;
  newId?: string;
  now?: string;
}

export interface SessionCopyResult {
  id: string;
  session: Session;
  parentId: string;
  mode: SessionCopyMode;
  name?: string;
  entries: SessionEntry[];
}

export async function forkSession(
  opts: SessionCopyOptions,
): Promise<SessionCopyResult> {
  return copySession("fork", opts);
}

export async function cloneSession(
  opts: SessionCopyOptions,
): Promise<SessionCopyResult> {
  return copySession("clone", opts);
}

async function copySession(
  mode: SessionCopyMode,
  opts: SessionCopyOptions,
): Promise<SessionCopyResult> {
  if (!isValidSessionId(opts.parentId)) {
    throw new Error(`Invalid session id: "${opts.parentId}"`);
  }
  const parent = await opts.store.open(opts.parentId);
  if (!parent) throw new Error(`Session ${opts.parentId} not found.`);
  // Raw copy on purpose: a fork/clone must reproduce the parent transcript
  // exactly (the child is gated again on every read). A gated copy would
  // silently lose entries and change the session's identity.
  const parentEntries = await parent.replayAllTrusted();
  const ts = opts.now ?? new Date().toISOString();
  const id = opts.newId ?? randomUUID();
  if (!isValidSessionId(id)) throw new Error(`Invalid session id: "${id}"`);
  if (id === opts.parentId) {
    throw new Error("A fork/clone must use a new session id.");
  }

  const entries: SessionEntry[] = parentEntries.map((e) => ({ ...e }));
  const parentTitle = [...parentEntries]
    .reverse()
    .find((e): e is Extract<SessionEntry, { type: "title" }> => e.type === "title")
    ?.title;

  let name = opts.name;
  if (mode === "fork") {
    const branchName = name ?? `fork-of-${opts.parentId.slice(0, 8)}`;
    entries.push({
      type: "branch",
      ts,
      parentId: opts.parentId,
      name: branchName,
    });
    if (!name) {
      name = parentTitle ? `${parentTitle} (fork)` : branchName;
    }
  }
  if (name) {
    entries.push({ type: "title", ts, title: name });
  }

  const child = await opts.store.create(id);
  await atomicWriteSessionLog(child.path, entries);
  return { id, session: child, parentId: opts.parentId, mode, name, entries };
}

/** Name the active session: append a title entry and mirror to state index. */
export async function renameSessionTitle(
  session: Session,
  title: string,
): Promise<void> {
  const clean = title.trim();
  if (!clean) throw new Error("Session name cannot be empty.");
  await session.append({
    type: "title",
    ts: new Date().toISOString(),
    title: clean,
  });
  // Best-effort state-index mirror for `dirgha state`.
  await renameInStateIndex(session.id, clean).catch(() => false);
}

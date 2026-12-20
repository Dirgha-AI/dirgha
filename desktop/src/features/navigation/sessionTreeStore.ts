/**
 * Collapsed branches and last-seen marks for the session tree.
 *
 * One module-level store serves every project group in the sidebar. A hook per
 * group would each read the storage key once and then write its own view back
 * over the others, losing collapses in every group but the last one touched.
 *
 * Stored data is a convenience, never a dependency: a malformed, oversized or
 * hostile record is discarded and the tree still renders and navigates.
 */

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "deepcode.desktop.sessionTree.v1";
const MAX_SEEN_ENTRIES = 500;
const MAX_COLLAPSED_ENTRIES = 1000;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface SessionTreeState {
  collapsed: readonly string[];
  seen: Readonly<Record<string, string>>;
}

const EMPTY: SessionTreeState = { collapsed: [], seen: {} };

function sanitize(raw: unknown): SessionTreeState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return EMPTY;
  }
  const record = raw as Record<string, unknown>;
  const collapsed = Array.isArray(record.collapsed)
    ? [
        ...new Set(
          record.collapsed
            .filter(
              (entry): entry is string =>
                typeof entry === "string" && entry.length > 0,
            )
            .slice(0, MAX_COLLAPSED_ENTRIES),
        ),
      ]
    : [];
  const seen: Record<string, string> = {};
  const rawSeen = record.seen;
  if (typeof rawSeen === "object" && rawSeen !== null && !Array.isArray(rawSeen)) {
    for (const [key, value] of Object.entries(rawSeen)) {
      if (UNSAFE_KEYS.has(key) || key.length === 0) continue;
      if (typeof value !== "string" || value.length === 0) continue;
      seen[key] = value;
    }
  }
  return { collapsed, seen };
}

function read(): SessionTreeState {
  try {
    const text = window.localStorage.getItem(STORAGE_KEY);
    if (!text) return EMPTY;
    return sanitize(JSON.parse(text));
  } catch {
    return EMPTY;
  }
}

let state: SessionTreeState | null = null;
const listeners = new Set<() => void>();

function emit(next: SessionTreeState): void {
  state = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage may be full or denied; navigation must keep working.
  }
  for (const listener of [...listeners]) listener();
}

export function getSessionTreeState(): SessionTreeState {
  if (state === null) state = read();
  return state;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSessionTreeState(): SessionTreeState {
  return useSyncExternalStore(subscribe, getSessionTreeState, getSessionTreeState);
}

export function toggleSessionBranch(sessionId: string): void {
  if (!sessionId) return;
  const current = getSessionTreeState();
  const collapsed = current.collapsed.includes(sessionId)
    ? current.collapsed.filter((id) => id !== sessionId)
    : [...current.collapsed, sessionId].slice(-MAX_COLLAPSED_ENTRIES);
  emit({ collapsed, seen: current.seen });
}

export function expandSessionBranch(sessionId: string): void {
  if (!sessionId) return;
  const current = getSessionTreeState();
  if (!current.collapsed.includes(sessionId)) return;
  emit({
    collapsed: current.collapsed.filter((id) => id !== sessionId),
    seen: current.seen,
  });
}

export function collapseSessionBranch(sessionId: string): void {
  if (!sessionId) return;
  const current = getSessionTreeState();
  if (current.collapsed.includes(sessionId)) return;
  emit({
    collapsed: [...current.collapsed, sessionId].slice(-MAX_COLLAPSED_ENTRIES),
    seen: current.seen,
  });
}

/** Record the update this Session was last opened at. Bounded so a long-lived
 * install cannot grow the storage record without limit. */
export function markSessionSeen(sessionId: string, updatedAt: string): void {
  if (!sessionId || !updatedAt) return;
  const current = getSessionTreeState();
  if (current.seen[sessionId] === updatedAt) return;
  const seen: Record<string, string> = { ...current.seen, [sessionId]: updatedAt };
  const keys = Object.keys(seen);
  if (keys.length > MAX_SEEN_ENTRIES) {
    const keep = keys
      .sort((left, right) => seen[right].localeCompare(seen[left]))
      .slice(0, MAX_SEEN_ENTRIES);
    for (const key of keys) {
      if (!keep.includes(key)) delete seen[key];
    }
  }
  emit({ collapsed: current.collapsed, seen });
}

/** Reset the cached snapshot and listeners; tests only. */
export function __resetSessionTreeStoreForTests(): void {
  state = null;
  listeners.clear();
}

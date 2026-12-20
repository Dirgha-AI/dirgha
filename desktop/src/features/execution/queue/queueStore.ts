/**
 * Per-Session persistence for the composer's pending queue.
 *
 * The queue belongs to a Session, not to the composer component: switching
 * Sessions, expanding a pane, or reloading the window must not drop what the
 * user already queued. A module store keyed by thread id gives the hook one
 * snapshot per Session, writes through to storage on every change, and lets
 * two mounts of the composer agree on the same list.
 *
 * The cache is checked against the stored string on every read, so a queue
 * cleared from another window (or by a test) is picked up instead of being
 * served from a stale copy. Storage is optional: a private window or a full
 * quota degrades to an in-memory queue, and queued text is never the reason
 * input is refused.
 */

import {
  QUEUE_LIMIT,
  sanitizeQueue,
  type QueuedMessage,
} from "./queueModel";

const KEY_PREFIX = "deepcode.desktop.queue.v1";

interface Entry {
  items: QueuedMessage[];
  /** The exact string these items were parsed from or written to. */
  raw: string | null;
  /** Storage refused a write; keep serving memory until it recovers. */
  memoryOnly: boolean;
}

const cache = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

function storageKey(threadId: string): string {
  return `${KEY_PREFIX}.${threadId}`;
}

function storedValue(threadId: string): string | null {
  try {
    return localStorage.getItem(storageKey(threadId));
  } catch {
    return cache.get(threadId)?.raw ?? null;
  }
}

/** The current queue for one Session (cached so snapshots stay stable). */
export function readQueued(threadId: string): QueuedMessage[] {
  const cached = cache.get(threadId);
  const raw = storedValue(threadId);
  if (cached && (cached.memoryOnly || cached.raw === raw)) return cached.items;
  let parsed: unknown = [];
  try {
    parsed = raw ? JSON.parse(raw) : [];
  } catch {
    parsed = [];
  }
  const items = sanitizeQueue(parsed).slice(0, QUEUE_LIMIT);
  cache.set(threadId, { items, raw, memoryOnly: false });
  return items;
}

/** Replace one Session's queue and notify its subscribers. */
export function writeQueued(
  threadId: string,
  items: readonly QueuedMessage[],
): void {
  const next = [...items];
  const raw = next.length ? JSON.stringify(next) : null;
  try {
    if (raw) localStorage.setItem(storageKey(threadId), raw);
    else localStorage.removeItem(storageKey(threadId));
    cache.set(threadId, { items: next, raw, memoryOnly: false });
  } catch {
    cache.set(threadId, { items: next, raw: null, memoryOnly: true });
  }
  for (const listener of listeners.get(threadId) ?? []) listener();
}

export function subscribeQueued(
  threadId: string,
  listener: () => void,
): () => void {
  const forThread = listeners.get(threadId) ?? new Set<() => void>();
  forThread.add(listener);
  listeners.set(threadId, forThread);
  return () => {
    forThread.delete(listener);
    if (forThread.size === 0) listeners.delete(threadId);
  };
}

/** Drop the cached copy so the next read re-parses storage (tests only). */
export function __resetQueueStoreForTests(): void {
  cache.clear();
  listeners.clear();
}

/**
 * Durable storage for the notification inbox, over the existing
 * `NotificationEntry` records and `notificationCenterReducer` actions.
 *
 * Read policy: validate each record field by field. Invalid records are
 * dropped and counted; a corrupt envelope drops as one record. Reads never
 * throw. Write policy: bound the list to `MAX_CENTER_ENTRIES` (oldest read
 * entries first, then oldest unread), then persist. A storage failure is
 * reported as `offline`, never softened into success.
 */

import {
  boundNotificationEntries,
  MAX_CENTER_ENTRIES,
  notificationCenterReducer,
  type NotificationCenterAction,
  type NotificationEntry,
} from "../notificationCenter.logic";
import type { NotificationCategory, NotificationTarget } from "../types";
import type {
  NotificationInboxActionResult,
  NotificationInboxClient,
  NotificationInboxLoadResult,
} from "./inboxTypes";

export const NOTIFICATION_INBOX_KEY = "dirgha.notificationInbox.v1";
export const NOTIFICATION_INBOX_VERSION = 1;

export interface InboxStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const CATEGORIES: readonly NotificationCategory[] = [
  "approval",
  "runFinished",
  "error",
];

const TARGET_FIELDS = [
  "threadId",
  "approvalId",
  "turnId",
  "itemId",
  "filePath",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTarget(value: unknown): NotificationTarget | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return "invalid";
  const target: NotificationTarget = {};
  for (const field of TARGET_FIELDS) {
    const raw = value[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string") return "invalid";
    const trimmed = raw.trim();
    if (trimmed) target[field] = trimmed;
  }
  return Object.keys(target).length > 0 ? target : null;
}

/** Validate one stored record; malformed records become `null`. */
export function parseNotificationEntry(value: unknown): NotificationEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id.trim()) return null;
  if (
    typeof value.category !== "string" ||
    !(CATEGORIES as readonly string[]).includes(value.category)
  ) {
    return null;
  }
  if (typeof value.title !== "string" || !value.title.trim()) return null;
  if (typeof value.body !== "string") return null;
  if (
    typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) ||
    value.createdAt < 0
  ) {
    return null;
  }
  if (typeof value.read !== "boolean") return null;
  const target = parseTarget(value.target);
  if (target === "invalid") return null;
  const entry: NotificationEntry = {
    id: value.id,
    category: value.category as NotificationCategory,
    title: value.title,
    body: value.body,
    createdAt: value.createdAt,
    read: value.read,
  };
  if (target) entry.target = target;
  return entry;
}

export interface ParsedInbox {
  entries: NotificationEntry[];
  dropped: number;
}

/**
 * Parse one stored payload. Every failure path returns a list (possibly
 * empty) plus a dropped count; corrupt records are never rendered as fact.
 */
export function parseStoredInbox(raw: string | null): ParsedInbox {
  if (raw === null || raw === "") return { entries: [], dropped: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], dropped: 1 };
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== NOTIFICATION_INBOX_VERSION ||
    !Array.isArray(parsed.entries)
  ) {
    return { entries: [], dropped: 1 };
  }
  let dropped = 0;
  const seen = new Set<string>();
  const entries: NotificationEntry[] = [];
  for (const candidate of parsed.entries) {
    const entry = parseNotificationEntry(candidate);
    if (!entry) {
      dropped += 1;
      continue;
    }
    if (seen.has(entry.id)) {
      dropped += 1;
      continue;
    }
    seen.add(entry.id);
    entries.push(entry);
  }
  if (entries.length > MAX_CENTER_ENTRIES) {
    const bounded = boundNotificationEntries(entries);
    dropped += entries.length - bounded.length;
    return { entries: bounded, dropped };
  }
  return { entries, dropped };
}

export function serializeInbox(entries: readonly NotificationEntry[]): string {
  return JSON.stringify({
    version: NOTIFICATION_INBOX_VERSION,
    entries: boundNotificationEntries(entries),
  });
}

export type InboxStorageRead =
  | { kind: "ok"; entries: NotificationEntry[]; dropped: number; message?: never }
  | { kind: "offline"; entries: []; dropped: 0; message: string };

const OFFLINE_MESSAGE =
  "The local notification store is unavailable, so notifications can't be read or saved right now.";

export function loadInboxFromStorage(
  storage: InboxStorage | null | undefined,
): InboxStorageRead {
  if (!storage) {
    return { kind: "offline", entries: [], dropped: 0, message: OFFLINE_MESSAGE };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(NOTIFICATION_INBOX_KEY);
  } catch {
    return { kind: "offline", entries: [], dropped: 0, message: OFFLINE_MESSAGE };
  }
  const parsed = parseStoredInbox(raw);
  return { kind: "ok", ...parsed };
}

export function saveInboxToStorage(
  storage: InboxStorage | null | undefined,
  entries: readonly NotificationEntry[],
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(NOTIFICATION_INBOX_KEY, serializeInbox(entries));
    return true;
  } catch {
    return false;
  }
}

function abortError(): DOMException {
  return new DOMException("The notification inbox request was aborted.", "AbortError");
}

/**
 * Durable adapter used where no live shell controller exists (previews and
 * direct storage use). It reads and writes the same versioned record the
 * shell persists.
 */
export function createLocalNotificationInboxClient(
  storage: InboxStorage | null | undefined,
): NotificationInboxClient {
  return {
    async load(signal?: AbortSignal): Promise<NotificationInboxLoadResult> {
      if (signal?.aborted) throw abortError();
      const read = loadInboxFromStorage(storage);
      if (read.kind === "offline") {
        return { kind: "offline", message: read.message };
      }
      return { kind: "ok", entries: read.entries, dropped: read.dropped };
    },
    async dispatch(
      action: NotificationCenterAction,
      signal?: AbortSignal,
    ): Promise<NotificationInboxActionResult> {
      if (signal?.aborted) throw abortError();
      const read = loadInboxFromStorage(storage);
      if (read.kind === "offline") {
        return { kind: "offline", message: read.message };
      }
      const reduced = notificationCenterReducer(
        { entries: read.entries },
        action,
      );
      const entries = boundNotificationEntries(reduced.entries);
      if (!saveInboxToStorage(storage, entries)) {
        return { kind: "offline", message: OFFLINE_MESSAGE };
      }
      return { kind: "ok", entries, dropped: read.dropped };
    },
  };
}

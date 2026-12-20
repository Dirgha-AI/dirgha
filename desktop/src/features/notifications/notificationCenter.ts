/**
 * The in-app notification center: a bounded, newest-first list with unread
 * counts. It is the honest fallback when the OS refuses a notification, and
 * it records every signal regardless, so nothing is silently lost.
 */

import type { Approval, Thread } from "../../generated/app-server";
import type { NotificationCategory, NotificationTarget } from "./types";

export interface NotificationEntry {
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  target?: NotificationTarget;
  createdAt: number;
  read: boolean;
}

export interface NotificationCenterState {
  entries: NotificationEntry[];
}

export type NotificationCenterAction =
  | { type: "add"; entry: NotificationEntry }
  | { type: "mark-read"; id: string }
  | { type: "mark-unread"; id: string }
  | { type: "mark-all-read" }
  | { type: "dismiss"; id: string }
  | { type: "clear" };

/** Old entries fall off; the center is a noticeboard, not a log. */
export const MAX_CENTER_ENTRIES = 50;

export const EMPTY_NOTIFICATION_CENTER: NotificationCenterState = { entries: [] };

/**
 * Keep the newest `limit` entries, dropping the oldest *read* entries first
 * and only falling back to the oldest unread entries when read entries run
 * out. The input order is preserved (newest first). Never mutates its input.
 */
export function boundNotificationEntries(
  entries: readonly NotificationEntry[],
  limit: number = MAX_CENTER_ENTRIES,
): NotificationEntry[] {
  if (limit <= 0) return [];
  if (entries.length <= limit) return entries.slice();
  const overflow = entries.length - limit;
  const indexed = entries.map((entry, index) => ({ entry, index }));
  const oldestFirst = (
    left: { entry: NotificationEntry; index: number },
    right: { entry: NotificationEntry; index: number },
  ) => {
    const delta = left.entry.createdAt - right.entry.createdAt;
    if (delta !== 0) return delta;
    // In a newest-first list a later index is older for a timestamp tie.
    return right.index - left.index;
  };
  const read = indexed.filter((item) => item.entry.read).sort(oldestFirst);
  const unread = indexed.filter((item) => !item.entry.read).sort(oldestFirst);
  const dropped = new Set(
    [...read, ...unread].slice(0, overflow).map((item) => item.index),
  );
  return entries.filter((_, index) => !dropped.has(index));
}

export function notificationCenterReducer(
  state: NotificationCenterState,
  action: NotificationCenterAction,
): NotificationCenterState {
  switch (action.type) {
    case "add": {
      const rest = state.entries.filter((entry) => entry.id !== action.entry.id);
      return {
        entries: boundNotificationEntries([action.entry, ...rest]),
      };
    }
    case "mark-read":
      return {
        entries: state.entries.map((entry) =>
          entry.id === action.id && !entry.read ? { ...entry, read: true } : entry,
        ),
      };
    case "mark-unread":
      return {
        entries: state.entries.map((entry) =>
          entry.id === action.id && entry.read ? { ...entry, read: false } : entry,
        ),
      };
    case "mark-all-read":
      return {
        entries: state.entries.map((entry) =>
          entry.read ? entry : { ...entry, read: true },
        ),
      };
    case "dismiss":
      return { entries: state.entries.filter((entry) => entry.id !== action.id) };
    case "clear":
      return EMPTY_NOTIFICATION_CENTER;
  }
}

export interface UnreadCounts {
  total: number;
  byCategory: Record<NotificationCategory, number>;
}

export function unreadCounts(
  entries: readonly NotificationEntry[],
): UnreadCounts {
  const byCategory: Record<NotificationCategory, number> = {
    approval: 0,
    runFinished: 0,
    error: 0,
  };
  let total = 0;
  for (const entry of entries) {
    if (entry.read) continue;
    total += 1;
    byCategory[entry.category] += 1;
  }
  return { total, byCategory };
}

/** One entry per approval: re-announcing the same request replaces it. */
export function approvalEntry(
  approval: Approval,
  thread: Thread | null,
  now: number,
): NotificationEntry {
  const tool =
    typeof approval.request.toolName === "string" && approval.request.toolName.trim()
      ? approval.request.toolName
      : "Sensitive operation";
  const threadName = thread?.title?.trim() || approval.threadId;
  return {
    id: `approval:${approval.id}`,
    category: "approval",
    title: `Approval needed: ${tool}`,
    body: `${threadName} is waiting for your decision.`,
    target: {
      threadId: approval.threadId,
      approvalId: approval.id,
      turnId: approval.turnId,
      itemId: approval.itemId,
    },
    createdAt: now,
    read: false,
  };
}

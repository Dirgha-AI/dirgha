/**
 * Pure inbox model: filtering, search, counts and deep-link extraction.
 *
 * Nothing here reads storage or invents entries. A record with no usable
 * target produces no link; blank ids and paths are ignored.
 */

import {
  MAX_CENTER_ENTRIES,
  unreadCounts,
  type NotificationEntry,
} from "../notificationCenter.logic";
import type { NotificationCategory } from "../types";
import {
  INBOX_FILTERS,
  type InboxDeepLink,
  type InboxFilter,
} from "./inboxTypes";

export interface InboxQuery {
  filter: InboxFilter;
  search?: string;
}

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase();
}

export function matchesInboxQuery(
  entry: NotificationEntry,
  query: InboxQuery,
): boolean {
  if (query.filter === "unread" && entry.read) return false;
  if (
    query.filter !== "all" &&
    query.filter !== "unread" &&
    entry.category !== query.filter
  ) {
    return false;
  }
  const needle = normalized(query.search ?? "");
  if (!needle) return true;
  return (
    normalized(entry.title).includes(needle) ||
    normalized(entry.body).includes(needle)
  );
}

/** Entries matching the filter/search, newest first, capped defensively. */
export function filterInboxEntries(
  entries: readonly NotificationEntry[],
  query: InboxQuery,
): NotificationEntry[] {
  return entries
    .filter((entry) => matchesInboxQuery(entry, query))
    .slice()
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, MAX_CENTER_ENTRIES);
}

export function inboxUnreadTotal(entries: readonly NotificationEntry[]): number {
  return unreadCounts(entries).total;
}

export function inboxUnreadByKind(
  entries: readonly NotificationEntry[],
): Record<NotificationCategory, number> {
  return unreadCounts(entries).byCategory;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Extract the deep link a notification carries. A session id wins when both
 * a session and a file are present; a file-only target still links to the
 * file; a blank or absent target has no link.
 */
export function deepLinkFor(entry: NotificationEntry): InboxDeepLink | null {
  const target = entry.target;
  if (!target) return null;
  const threadId = nonEmpty(target.threadId);
  const filePath = nonEmpty(target.filePath);
  if (threadId) {
    return {
      kind: "session",
      threadId,
      ...(filePath ? { filePath } : {}),
      ...(nonEmpty(target.approvalId)
        ? { approvalId: nonEmpty(target.approvalId) }
        : {}),
      ...(nonEmpty(target.turnId) ? { turnId: nonEmpty(target.turnId) } : {}),
      ...(nonEmpty(target.itemId) ? { itemId: nonEmpty(target.itemId) } : {}),
    };
  }
  if (filePath) return { kind: "file", filePath };
  return null;
}

export function deepLinkKindLabel(
  link: InboxDeepLink,
  labels: { session: string; file: string },
): string {
  return link.kind === "session" ? labels.session : labels.file;
}

/** Short body preview for list rows; full text stays in the title attribute. */
export function bodyPreview(body: string, max = 160): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function filterLabelDefault(filter: InboxFilter): string {
  switch (filter) {
    case "all":
      return "All";
    case "unread":
      return "Unread";
    case "approval":
      return "Approvals";
    case "runFinished":
      return "Run finished";
    case "error":
      return "Errors";
  }
}

export function kindLabelDefault(kind: NotificationCategory): string {
  switch (kind) {
    case "approval":
      return "Approval";
    case "runFinished":
      return "Run finished";
    case "error":
      return "Error";
  }
}

export function isInboxFilter(value: string): value is InboxFilter {
  return (INBOX_FILTERS as readonly string[]).includes(value);
}

export function formatInboxTimestamp(createdAt: number): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return date.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return date.toISOString();
  }
}

export function isoInboxTimestamp(createdAt: number): string | undefined {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

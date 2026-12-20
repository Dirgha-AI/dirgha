/**
 * Vocabulary and contracts for the standalone notification inbox.
 *
 * The inbox reads the same `NotificationEntry` records the in-app center
 * already stores and mutates them through the existing reducer actions. The
 * client is injectable: the app supplies the runtime adapter over the shell
 * controller, tests supply a fake, and nothing in the view touches storage.
 */

import type {
  NotificationCenterAction,
  NotificationEntry,
} from "../notificationCenter.logic";
import type { NotificationCategory } from "../types";

/** Below this width the inbox collapses to one compact column. */
export const INBOX_COMPACT_MAX_WIDTH = 600;
/** Below this width the filter bar stacks and the header wraps. */
export const INBOX_MEDIUM_MAX_WIDTH = 900;

export const INBOX_COMPACT_QUERY = `(max-width: ${INBOX_COMPACT_MAX_WIDTH}px)`;
export const INBOX_MEDIUM_QUERY = `(max-width: ${INBOX_MEDIUM_MAX_WIDTH}px)`;

export type InboxLayout = "compact" | "medium" | "wide";

export type InboxPhase = "loading" | "ready" | "offline" | "error";

export function inboxLayoutAt(width: number): InboxLayout {
  if (!Number.isFinite(width) || width <= INBOX_COMPACT_MAX_WIDTH) {
    return "compact";
  }
  if (width <= INBOX_MEDIUM_MAX_WIDTH) return "medium";
  return "wide";
}

export type InboxFilter = "all" | "unread" | NotificationCategory;

export const INBOX_FILTERS: readonly InboxFilter[] = [
  "all",
  "unread",
  "approval",
  "runFinished",
  "error",
];

export const INBOX_KINDS: readonly NotificationCategory[] = [
  "approval",
  "runFinished",
  "error",
];

/** Where a notification points. `session` may also carry a related file. */
export type InboxDeepLink =
  | {
      kind: "session";
      threadId: string;
      filePath?: string;
      approvalId?: string;
      turnId?: string;
      itemId?: string;
    }
  | { kind: "file"; filePath: string };

export type NotificationInboxLoadResult =
  | {
      kind: "ok";
      entries: NotificationEntry[];
      /** Corrupt records dropped while reading the store. */
      dropped: number;
    }
  | { kind: "offline"; message: string }
  | { kind: "error"; message: string };

export type NotificationInboxActionResult =
  | {
      kind: "ok";
      entries: NotificationEntry[];
      dropped: number;
    }
  | { kind: "offline"; message: string }
  | { kind: "error"; message: string };

/**
 * The inbox port. `dispatch` speaks the notification store's existing action
 * vocabulary (`mark-read`, `mark-unread`, `mark-all-read`, `dismiss`,
 * `clear`, `add`), so adapters compose with the reducer instead of copying it.
 */
export interface NotificationInboxClient {
  load(signal?: AbortSignal): Promise<NotificationInboxLoadResult>;
  dispatch(
    action: NotificationCenterAction,
    signal?: AbortSignal,
  ): Promise<NotificationInboxActionResult>;
}

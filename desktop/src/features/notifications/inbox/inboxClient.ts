/**
 * Runtime adapter over the shell's existing notifications controller.
 *
 * The shell already owns the live list (approvals, finished runs, errors)
 * and persists it through the versioned inbox store. This adapter exposes the
 * same controller through `NotificationInboxClient`, computing the next list
 * with the shared reducer so a page render updates immediately while the
 * controller's badge and tray follow on the next render.
 */

import {
  boundNotificationEntries,
  notificationCenterReducer,
  type NotificationCenterAction,
  type NotificationCenterState,
  type NotificationEntry,
} from "../notificationCenter.logic";
import type {
  NotificationInboxActionResult,
  NotificationInboxClient,
  NotificationInboxLoadResult,
} from "./inboxTypes";

/** The subset of the shell notifications controller the inbox consumes. */
export interface NotificationInboxController {
  readonly center: NotificationCenterState;
  readonly inboxDropped: number;
  readonly storageOffline: boolean;
  markRead(id: string): void;
  markUnread(id: string): void;
  markAllRead(): void;
  dismiss(id: string): void;
  clear(): void;
}

const OFFLINE_MESSAGE =
  "The local notification store is unavailable, so notifications can't be read or saved right now.";

/** Fail closed when no store is attached (e.g. an isolated preview). */
export const unavailableNotificationInboxClient: NotificationInboxClient = {
  async load(): Promise<NotificationInboxLoadResult> {
    return {
      kind: "offline",
      message: "No notification store is attached to this view.",
    };
  },
  async dispatch(): Promise<NotificationInboxActionResult> {
    return {
      kind: "offline",
      message: "No notification store is attached to this view.",
    };
  },
};

export function createRuntimeNotificationInboxClient(
  controller: NotificationInboxController,
): NotificationInboxClient {
  const apply = (action: NotificationCenterAction): boolean => {
    switch (action.type) {
      case "mark-read":
        controller.markRead(action.id);
        return true;
      case "mark-unread":
        controller.markUnread(action.id);
        return true;
      case "mark-all-read":
        controller.markAllRead();
        return true;
      case "dismiss":
        controller.dismiss(action.id);
        return true;
      case "clear":
        controller.clear();
        return true;
      case "add":
        // Approvals and run events create entries through the shell's
        // delivery path, not through the inbox view.
        return false;
    }
  };

  return {
    async load(): Promise<NotificationInboxLoadResult> {
      const entries = controller.center.entries.slice();
      if (controller.storageOffline && entries.length === 0) {
        return { kind: "offline", message: OFFLINE_MESSAGE };
      }
      return {
        kind: "ok",
        entries,
        dropped: controller.inboxDropped,
      };
    },
    async dispatch(
      action: NotificationCenterAction,
    ): Promise<NotificationInboxActionResult> {
      if (action.type === "add") {
        return {
          kind: "error",
          message: "Notifications can only be added by the shell's event stream.",
        };
      }
      const current: NotificationEntry[] = controller.center.entries;
      const next = boundNotificationEntries(
        notificationCenterReducer({ entries: current }, action).entries,
      );
      if (!apply(action)) {
        return {
          kind: "error",
          message: "That notification action is not supported.",
        };
      }
      return {
        kind: "ok",
        entries: next,
        dropped: controller.inboxDropped,
      };
    },
  };
}

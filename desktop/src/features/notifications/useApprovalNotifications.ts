/**
 * Keep the shell's notifications in step with the workspace: every pending
 * approval raises one center entry and one OS attempt, and an OS click is
 * routed back to the exact target through the caller's deep-link handler.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import type { Approval, Thread } from "../../generated/app-server";
import { deliverApprovalNotification } from "./approvalNotifications";
import {
  EMPTY_NOTIFICATION_CENTER,
  notificationCenterReducer,
  unreadCounts,
  type NotificationCenterState,
  type NotificationEntry,
} from "./notificationCenter";
import { loadNotificationPrefs } from "./prefs";
import { resolveOsNotifier } from "./osNotifier";
import type {
  NotificationTarget,
  OsNotificationPermission,
  OsNotifier,
} from "./types";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface ApprovalNotificationOptions {
  approvals: readonly Approval[];
  threads: readonly Thread[];
  /** Injectable for tests; defaults to the host's notifier. */
  notifier?: OsNotifier;
  /** Defaults to localStorage; null disables persistence reads. */
  storage?: StorageLike | null;
  now?(): number;
  onOpen(target: NotificationTarget): void | Promise<void>;
}

export interface ApprovalNotificationController {
  center: NotificationCenterState;
  unread: number;
  permission: OsNotificationPermission;
  markRead(id: string): void;
  markAllRead(): void;
  dismiss(id: string): void;
  clear(): void;
  open(entry: NotificationEntry): void;
  /** Ask the OS on a user gesture; a no-op when the host cannot ask. */
  requestPermission(): void;
}

export function useApprovalNotifications(
  options: ApprovalNotificationOptions,
): ApprovalNotificationController {
  const notifier = useMemo(
    () => options.notifier ?? resolveOsNotifier(),
    [options.notifier],
  );
  const [center, dispatch] = useReducer(
    notificationCenterReducer,
    EMPTY_NOTIFICATION_CENTER,
  );
  const [permission, setPermission] = useState<OsNotificationPermission>(
    "default",
  );
  // Pending approvals already announced; one entry per approval id.
  const announced = useRef(new Set<string>());
  const onOpenRef = useRef(options.onOpen);
  onOpenRef.current = options.onOpen;
  const nowRef = useRef(options.now);
  nowRef.current = options.now;
  const storage =
    options.storage === undefined ? browserStorage() : options.storage;

  useEffect(() => {
    let disposed = false;
    void Promise.resolve(notifier.permission())
      .then((value) => {
        if (!disposed) setPermission(value);
      })
      .catch(() => {
        if (!disposed) setPermission("unsupported");
      });
    const stop = notifier.onClick((target) => {
      void onOpenRef.current(target);
    });
    return () => {
      disposed = true;
      stop();
    };
  }, [notifier]);

  useEffect(() => {
    const pending = options.approvals.filter(
      (approval) => approval.status === "pending",
    );
    const fresh = pending.filter(
      (approval) => !announced.current.has(approval.id),
    );
    if (fresh.length === 0) return;
    for (const approval of fresh) announced.current.add(approval.id);
    for (const approval of fresh) {
      const thread =
        options.threads.find((candidate) => candidate.id === approval.threadId) ??
        null;
      const prefs = loadNotificationPrefs(storage);
      const now = nowRef.current ? nowRef.current() : Date.now();
      void deliverApprovalNotification({
        approval,
        thread,
        prefs,
        notifier,
        now,
        record: (entry) => dispatch({ type: "add", entry }),
      })
        .then((result) => setPermission(result.permission))
        .catch(() => undefined);
    }
  }, [notifier, options.approvals, options.threads, storage]);

  const unread = unreadCounts(center.entries).total;
  const open = useCallback((entry: NotificationEntry) => {
    dispatch({ type: "mark-read", id: entry.id });
    if (entry.target) void onOpenRef.current(entry.target);
  }, []);
  const requestPermission = useCallback(() => {
    if (!notifier.requestPermission) return;
    void Promise.resolve(notifier.requestPermission())
      .then((value) => setPermission(value))
      .catch(() => setPermission("unsupported"));
  }, [notifier]);

  return useMemo(
    () => ({
      center,
      unread,
      permission,
      markRead: (id: string) => dispatch({ type: "mark-read", id }),
      markAllRead: () => dispatch({ type: "mark-all-read" }),
      dismiss: (id: string) => dispatch({ type: "dismiss", id }),
      clear: () => dispatch({ type: "clear" }),
      open,
      requestPermission,
    }),
    [center, open, permission, requestPermission, unread],
  );
}

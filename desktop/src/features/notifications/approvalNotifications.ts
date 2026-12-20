/**
 * Approval → notification delivery.
 *
 * The in-app entry is recorded first and unconditionally; the OS alert is
 * then attempted only when preferences and quiet hours allow it. Whatever the
 * OS answers (shown, denied, unsupported, failed) comes back to the caller so
 * the UI can state it plainly instead of pretending the alert appeared.
 */

import type { Approval, Thread } from "../../generated/app-server";
import {
  approvalEntry,
  type NotificationEntry,
} from "./notificationCenter.logic";
import {
  shouldDeliver,
  type DeliverySuppression,
  type NotificationPrefs,
} from "./prefs";
import type {
  NotificationTarget,
  OsNotificationDelivery,
  OsNotificationPermission,
  OsNotificationRequest,
  OsNotifier,
} from "./types";

export function approvalTarget(approval: Approval): NotificationTarget {
  return {
    threadId: approval.threadId,
    approvalId: approval.id,
    turnId: approval.turnId,
    itemId: approval.itemId,
  };
}

export function approvalNotificationRequest(
  approval: Approval,
  thread: Thread | null,
  sound: boolean,
): OsNotificationRequest {
  const entry = approvalEntry(approval, thread, 0);
  return {
    id: entry.id,
    category: "approval",
    title: entry.title,
    body: entry.body,
    target: entry.target,
    tag: entry.id,
    silent: !sound,
  };
}

export type OsDeliveryOutcome = OsNotificationDelivery | "suppressed";

export interface ApprovalNotificationResult {
  entry: NotificationEntry;
  os: OsDeliveryOutcome;
  suppression?: DeliverySuppression;
  permission: OsNotificationPermission;
}

export interface DeliverApprovalOptions {
  approval: Approval;
  thread: Thread | null;
  prefs: NotificationPrefs;
  notifier: OsNotifier;
  now: number;
  /** Called synchronously with the entry before the OS is touched. */
  record?(entry: NotificationEntry): void;
}

export async function deliverApprovalNotification({
  approval,
  thread,
  prefs,
  notifier,
  now,
  record,
}: DeliverApprovalOptions): Promise<ApprovalNotificationResult> {
  const entry = approvalEntry(approval, thread, now);
  record?.(entry);
  const decision = shouldDeliver(prefs, "approval", new Date(now));
  const permission = await Promise.resolve(notifier.permission()).catch(
    () => "unsupported" as const,
  );
  if (!decision.deliver) {
    return { entry, os: "suppressed", suppression: decision.suppression, permission };
  }
  const os = await notifier
    .show(approvalNotificationRequest(approval, thread, prefs.sound))
    .catch(() => "failed" as const);
  return { entry, os, permission };
}

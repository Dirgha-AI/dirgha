/**
 * Notification vocabulary shared by the desktop shell.
 *
 * A notification is raised locally (this machine only) and has two outlets:
 * the operating system (through an injectable notifier) and the in-app
 * notification center. Neither outlet ever gates the action being announced:
 * an approval still blocks until it is decided, whether or not a signal was
 * seen.
 */

/** The three user-facing families the preferences switch on and off. */
export type NotificationCategory = "approval" | "runFinished" | "error";

/**
 * Where a notification points. Approval targets carry the exact thread,
 * turn, item and approval so a click can land on the request itself.
 */
export interface NotificationTarget {
  /** The related session, when the notification points at one. */
  threadId?: string;
  approvalId?: string;
  turnId?: string;
  itemId?: string;
  /** Optional repo-relative file the notification points at. */
  filePath?: string;
}

export type OsNotificationPermission =
  | "granted"
  | "denied"
  | "default"
  | "unsupported";

export type OsNotificationDelivery =
  | "shown"
  | "denied"
  | "unsupported"
  | "failed";

export interface OsNotificationRequest {
  /** Stable identity: a repeated request for the same id replaces. */
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  target?: NotificationTarget;
  /** OS-side coalescing key; defaults to the id. */
  tag?: string;
  silent?: boolean;
}

/**
 * The operating-system notification port. Desktop hosts implement it over
 * their native bridge, the web host over the browser Notification API, and
 * tests over an in-memory adapter. Every method is allowed to fail softly:
 * a notification is a courtesy, never a reason to crash the shell.
 */
export interface OsNotifier {
  permission(): Promise<OsNotificationPermission> | OsNotificationPermission;
  /** Ask the host once; returns the permission after the ask. */
  requestPermission?(): Promise<OsNotificationPermission>;
  show(request: OsNotificationRequest): Promise<OsNotificationDelivery>;
  /** A click on a delivered notification, with the target it carried. */
  onClick(listener: (target: NotificationTarget) => void): () => void;
}

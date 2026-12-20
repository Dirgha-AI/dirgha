/**
 * Shared vocabulary for the OS notification/tray lane.
 *
 * The native shell is always behind a port: tests and previews use a fake
 * host, the real shell injects one on `window.__DIRGHA_DESKTOP__`, and a
 * missing host is represented by `null` and reported as unsupported. Nothing
 * in this folder silently turns an absent native capability into a no-op.
 */

import type {
  NotificationCategory,
  OsNotificationRequest,
} from "../types";
import type { DeepLinkPayload } from "./deepLink";
import type { TrayNativeHost } from "./trayAdapter";

export type OsPermission = "granted" | "denied" | "default" | "unsupported";

export type OsNativeFailureReason = "denied" | "unsupported" | "failed" | "not-found";

/** Every native host call answers with an explicit envelope, never a bare void. */
export type OsHostResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: OsNativeFailureReason; message?: string };

/** What the native shell is handed when a notification is shown. */
export interface OsNotificationPayload {
  /** Stable identity: a repeated id replaces the previous notification. */
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  /** OS-side coalescing tag; defaults to the id. */
  tag: string;
  silent: boolean;
  /** Self-contained deep-link payload, or null when there is no destination. */
  deepLink: DeepLinkPayload | null;
}

/** The activation event a native host emits when a notification is clicked. */
export interface OsClickEvent {
  /** The id of the notification the user activated. */
  id: string;
  /**
   * Optional destination supplied by the host itself (some shells serialize
   * the payload or URI they stored); when absent the adapter uses the payload
   * it recorded at show time.
   */
  deepLink?: string | DeepLinkPayload | null;
}

/** The native notification port. show, dismiss and click are all explicit. */
export interface OsNativeHost {
  permission(): Promise<OsPermission> | OsPermission;
  /** Ask the OS on a user gesture; omit where the host cannot ask. */
  requestPermission?(): Promise<OsPermission>;
  show(payload: OsNotificationPayload): Promise<OsHostResult<{ id: string }>>;
  dismiss(id: string): Promise<OsHostResult<{ id: string }>>;
  onClick(listener: (event: OsClickEvent) => void): () => void;
}

export type OsDeliveryOutcome = "shown" | "denied" | "unsupported" | "failed";

export interface OsDeliveryResult {
  id: string;
  outcome: OsDeliveryOutcome;
  /** Permission observed at delivery time. */
  permission: OsPermission;
  /** True whenever the OS refused or could not show it: the in-app list still has it. */
  inAppFallback: boolean;
  deepLink: DeepLinkPayload | null;
  /** Present when the outcome is not "shown": why the OS did not show it. */
  reason?: string;
}

export type OsDismissStatus = "dismissed" | "absent" | "denied" | "unsupported" | "failed";

export interface OsDismissResult {
  id: string;
  status: OsDismissStatus;
  reason?: string;
}

/** What a click resolved to, derived only from host evidence and stored payloads. */
export type OsClickResolution =
  | { kind: "deep-link"; id: string; link: DeepLinkPayload }
  | { kind: "no-target"; id: string }
  | { kind: "unknown-notification"; id: string }
  | { kind: "invalid-link"; id: string; reason: string };

export interface OsAvailability {
  hostPresent: boolean;
  permission: OsPermission;
  /** False whenever the OS cannot currently show an alert. */
  canDeliver: boolean;
  status: "available" | "needs-permission" | "denied" | "unavailable";
  messageKey: string | null;
  canRequest: boolean;
  /** Where a refused alert can still be found. */
  fallback: "none" | "in-app";
}

/** The adapter interface the UI consumes: availability, show, dismiss, click. */
export interface OsNotificationsAdapter {
  readonly hostPresent: boolean;
  permission(): Promise<OsPermission>;
  requestPermission(): Promise<OsPermission>;
  availability(): Promise<OsAvailability>;
  show(request: OsNotificationRequest): Promise<OsDeliveryResult>;
  dismiss(id: string): Promise<OsDismissResult>;
  onClick(listener: (resolution: OsClickResolution) => void): () => void;
}

/** What a native shell may inject on the window, when it is present at all. */
export interface DesktopOsScope {
  __DIRGHA_DESKTOP__?: {
    notifications?: OsNativeHost | null;
    tray?: TrayNativeHost | null;
  };
}

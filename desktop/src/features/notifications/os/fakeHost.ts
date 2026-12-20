/**
 * In-memory fake of the desktop OS host for deterministic end-to-end tests.
 *
 * It implements both native ports behind one object and exposes the same
 * `__DIRGHA_DESKTOP__` scope shape the real shell injects, so tests can resolve
 * adapters exactly the way the app does. It records every call, lets a test
 * simulate permission changes, host failures, clicks (including stale ones)
 * and tray menu presses (refusing disabled items).
 */

import type { DeepLinkPayload } from "./deepLink";
import type { TrayNativeHost } from "./trayAdapter";
import type {
  TrayCommand,
  TrayCommandType,
  TrayMenuItem,
  TraySnapshot,
} from "./trayModel";
import type {
  DesktopOsScope,
  OsClickEvent,
  OsNativeFailureReason,
  OsNativeHost,
  OsNotificationPayload,
  OsPermission,
} from "./types";

export interface FakeDesktopHostOptions {
  /** Initial OS permission; defaults to granted. */
  permission?: OsPermission;
  /** Permission the OS returns when the user is asked; defaults to unchanged. */
  requestResult?: OsPermission;
  /** Omit the notification host from the injected scope. */
  notificationsPresent?: boolean;
  /** Omit the tray host from the injected scope. */
  trayPresent?: boolean;
}

interface PendingFailure {
  reason: OsNativeFailureReason;
  message?: string;
}

export interface FakeDesktopHost {
  readonly notifications: OsNativeHost;
  readonly tray: TrayNativeHost;
  readonly scope: DesktopOsScope;

  // Notification host inspection and simulation.
  readonly delivered: readonly OsNotificationPayload[];
  readonly showCalls: readonly OsNotificationPayload[];
  readonly dismissCalls: readonly string[];
  readonly permissionState: OsPermission;
  readonly requestCalls: number;
  readonly clickListeners: number;
  setPermission(next: OsPermission): void;
  setPermissionProbeThrows(throws: boolean): void;
  failNextShow(reason?: OsNativeFailureReason, message?: string): void;
  failNextDismiss(reason?: OsNativeFailureReason, message?: string): void;
  /** Simulate a user clicking a notification that is currently delivered. */
  click(id: string, override?: { deepLink?: string | DeepLinkPayload | null }): boolean;
  /** Emit a click event without any delivered-notification check (stale/foreign). */
  forceClick(id: string, event?: Partial<OsClickEvent>): void;

  // Tray host inspection and simulation.
  readonly traySnapshot: TraySnapshot | null;
  readonly trayApplyCalls: number;
  readonly trayActionListeners: number;
  readonly trayEmitted: readonly TrayCommand[];
  readonly trayUnhandled: readonly (TrayCommandType | string)[];
  failNextTrayApply(reason?: OsNativeFailureReason, message?: string): void;
  /** Press a visible, enabled tray menu action; disabled items are refused. */
  pressTray(target: TrayCommandType | TrayCommand): boolean;
  /** Emit a tray command directly, bypassing the menu's enabled state. */
  emitTrayCommand(command: TrayCommand): void;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function findMenuCommand(
  snapshot: TraySnapshot | null,
  type: string,
): Extract<TrayMenuItem, { kind: "action" }> | null {
  if (!snapshot) return null;
  for (const item of snapshot.menu) {
    if (item.kind === "action" && item.id === type) return item;
  }
  return null;
}

export function createFakeDesktopHost(
  options: FakeDesktopHostOptions = {},
): FakeDesktopHost {
  let permissionState: OsPermission = options.permission ?? "granted";
  let permissionProbeThrows = false;
  let requestCalls = 0;
  let pendingShowFailure: PendingFailure | null = null;
  let pendingDismissFailure: PendingFailure | null = null;
  let pendingTrayFailure: PendingFailure | null = null;

  const visible = new Map<string, OsNotificationPayload>();
  const showCalls: OsNotificationPayload[] = [];
  const dismissCalls: string[] = [];
  const clickListeners = new Set<(event: OsClickEvent) => void>();

  let traySnapshot: TraySnapshot | null = null;
  let trayApplyCalls = 0;
  const trayListeners = new Set<(command: TrayCommand) => void>();
  const trayEmitted: TrayCommand[] = [];
  const trayUnhandled: (TrayCommandType | string)[] = [];

  const notifications: OsNativeHost = {
    permission() {
      if (permissionProbeThrows) throw new Error("permission probe failed");
      return permissionState;
    },
    async requestPermission() {
      requestCalls += 1;
      if (permissionProbeThrows) throw new Error("permission request failed");
      if (options.requestResult !== undefined) {
        permissionState = options.requestResult;
      }
      return permissionState;
    },
    async show(payload) {
      showCalls.push(clone(payload));
      if (pendingShowFailure) {
        const failure = pendingShowFailure;
        pendingShowFailure = null;
        return {
          ok: false as const,
          reason: failure.reason,
          ...(failure.message !== undefined ? { message: failure.message } : {}),
        };
      }
      if (permissionState !== "granted") {
        return {
          ok: false as const,
          reason: permissionState === "unsupported" ? ("unsupported" as const) : ("denied" as const),
        };
      }
      visible.set(payload.id, clone(payload));
      return { ok: true as const, value: { id: payload.id } };
    },
    async dismiss(id) {
      dismissCalls.push(id);
      if (pendingDismissFailure) {
        const failure = pendingDismissFailure;
        pendingDismissFailure = null;
        return {
          ok: false as const,
          reason: failure.reason,
          ...(failure.message !== undefined ? { message: failure.message } : {}),
        };
      }
      if (!visible.has(id)) return { ok: false as const, reason: "not-found" as const };
      visible.delete(id);
      return { ok: true as const, value: { id } };
    },
    onClick(listener) {
      clickListeners.add(listener);
      return () => {
        clickListeners.delete(listener);
      };
    },
  };

  const tray: TrayNativeHost = {
    apply(snapshot) {
      trayApplyCalls += 1;
      if (pendingTrayFailure) {
        const failure = pendingTrayFailure;
        pendingTrayFailure = null;
        return {
          ok: false as const,
          reason: failure.reason,
          ...(failure.message !== undefined ? { message: failure.message } : {}),
        };
      }
      traySnapshot = clone(snapshot);
      return { ok: true as const, value: { applied: true as const } };
    },
    onAction(listener) {
      trayListeners.add(listener);
      return () => {
        trayListeners.delete(listener);
      };
    },
  };

  const scope: DesktopOsScope = {
    __DIRGHA_DESKTOP__: {
      ...(options.notificationsPresent === false ? {} : { notifications }),
      ...(options.trayPresent === false ? {} : { tray }),
    },
  };

  function emitClick(event: OsClickEvent): void {
    for (const listener of clickListeners) listener(event);
  }

  return {
    notifications,
    tray,
    scope,
    get delivered() {
      return Array.from(visible.values()).map(clone);
    },
    get showCalls() {
      return showCalls.map(clone);
    },
    get dismissCalls() {
      return dismissCalls.slice();
    },
    get permissionState() {
      return permissionState;
    },
    get requestCalls() {
      return requestCalls;
    },
    get clickListeners() {
      return clickListeners.size;
    },
    setPermission(next) {
      permissionState = next;
    },
    setPermissionProbeThrows(throws) {
      permissionProbeThrows = throws;
    },
    failNextShow(reason = "failed", message) {
      pendingShowFailure = { reason, ...(message !== undefined ? { message } : {}) };
    },
    failNextDismiss(reason = "failed", message) {
      pendingDismissFailure = { reason, ...(message !== undefined ? { message } : {}) };
    },
    click(id, override) {
      if (!visible.has(id)) return false;
      const event: OsClickEvent = { id };
      if (override && override.deepLink !== undefined) {
        event.deepLink = override.deepLink;
      }
      emitClick(event);
      return true;
    },
    forceClick(id, event) {
      emitClick({ id, ...(event ?? {}) });
    },
    get traySnapshot() {
      return traySnapshot ? clone(traySnapshot) : null;
    },
    get trayApplyCalls() {
      return trayApplyCalls;
    },
    get trayActionListeners() {
      return trayListeners.size;
    },
    get trayEmitted() {
      return trayEmitted.map(clone);
    },
    get trayUnhandled() {
      return trayUnhandled.slice();
    },
    failNextTrayApply(reason = "failed", message) {
      pendingTrayFailure = { reason, ...(message !== undefined ? { message } : {}) };
    },
    pressTray(target) {
      const type = typeof target === "string" ? target : target.type;
      const item = findMenuCommand(traySnapshot, type);
      if (!item || !item.enabled) {
        trayUnhandled.push(type);
        return false;
      }
      const command = clone(item.command);
      trayEmitted.push(command);
      for (const listener of trayListeners) listener(command);
      return true;
    },
    emitTrayCommand(command) {
      const copy = clone(command);
      trayEmitted.push(copy);
      for (const listener of trayListeners) listener(copy);
    },
  };
}

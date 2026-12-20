/**
 * OS notification adapters, all behind the `OsNotifier` port.
 *
 * - Browser/web host: the standard Notification API.
 * - Desktop host: a bridge the native shell injects
 *   (`window.__DIRGHA_DESKTOP__.notifications`). The shell owns permission,
 *   delivery and activation; this module only normalizes its answers.
 * - In-memory: for tests and previews.
 *
 * A missing or refusing host is a normal state, not an error: the in-app
 * center still records everything, and the UI says plainly that desktop
 * alerts are unavailable.
 */

import type {
  NotificationTarget,
  OsNotificationDelivery,
  OsNotificationPermission,
  OsNotificationRequest,
  OsNotifier,
} from "./types";

/** The part of the browser Notification API this module uses. */
export interface BrowserNotificationInstance {
  onclick: ((event: unknown) => void) | null;
  close(): void;
}

export interface BrowserNotificationConstructor {
  new (
    title: string,
    options?: { body?: string; tag?: string; silent?: boolean },
  ): BrowserNotificationInstance;
  permission: string;
  requestPermission?(): Promise<string>;
}

export interface DesktopNotificationBridge {
  permission(): Promise<OsNotificationPermission> | OsNotificationPermission;
  requestPermission?(): Promise<OsNotificationPermission>;
  show(request: OsNotificationRequest): Promise<OsNotificationDelivery>;
  onClick(
    listener: (target: NotificationTarget) => void,
  ): Promise<() => void> | (() => void);
}

export interface DesktopHostScope {
  __DIRGHA_DESKTOP__?: {
    notifications?: DesktopNotificationBridge;
  };
}

function normalizePermission(value: unknown): OsNotificationPermission {
  switch (value) {
    case "granted":
    case "denied":
    case "default":
      return value;
    default:
      return "unsupported";
  }
}

function browserConstructor(): BrowserNotificationConstructor | null {
  if (typeof Notification === "undefined") return null;
  return Notification as unknown as BrowserNotificationConstructor;
}

/** The web adapter: real OS alerts wherever the browser grants them. */
export function createBrowserNotifier(
  ctor: BrowserNotificationConstructor | null = browserConstructor(),
): OsNotifier {
  const listeners = new Set<(target: NotificationTarget) => void>();
  const targetsByTag = new Map<string, NotificationTarget>();

  const permission = (): OsNotificationPermission =>
    ctor ? normalizePermission(ctor.permission) : "unsupported";

  return {
    permission,
    async requestPermission() {
      if (!ctor || typeof ctor.requestPermission !== "function") return permission();
      try {
        return normalizePermission(await ctor.requestPermission());
      } catch {
        return permission();
      }
    },
    async show(request) {
      if (!ctor) return "unsupported";
      const state = permission();
      if (state === "denied") return "denied";
      // Never prompt implicitly from a background event: a browser asks
      // for permission on a user gesture, and a silent failure is honest.
      if (state !== "granted") return "denied";
      try {
        const tag = request.tag ?? request.id;
        if (request.target) targetsByTag.set(tag, request.target);
        const notification = new ctor(request.title, {
          body: request.body,
          tag,
          silent: request.silent,
        });
        notification.onclick = () => {
          const target = targetsByTag.get(tag);
          if (!target) return;
          for (const listener of listeners) listener(target);
        };
        return "shown";
      } catch {
        return "failed";
      }
    },
    onClick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The desktop adapter over a native bridge; absent bridge = unsupported. */
export function createDesktopNotifier(
  bridge: DesktopNotificationBridge | null | undefined,
): OsNotifier {
  if (!bridge) {
    return {
      permission: () => "unsupported",
      show: async () => "unsupported",
      onClick: () => () => undefined,
    };
  }
  return {
    async permission() {
      try {
        return normalizePermission(await bridge.permission());
      } catch {
        return "unsupported";
      }
    },
    async requestPermission() {
      if (!bridge.requestPermission) return normalizePermission(await bridge.permission());
      try {
        return normalizePermission(await bridge.requestPermission());
      } catch {
        return "unsupported";
      }
    },
    async show(request) {
      try {
        return await bridge.show(request);
      } catch {
        return "failed";
      }
    },
    onClick(listener) {
      let stopped = false;
      let stop: (() => void) | null = null;
      try {
        const subscription = bridge.onClick((target) => {
          if (!stopped) listener(target);
        });
        if (typeof subscription === "function") stop = subscription;
        else void subscription.then((cleanup) => {
          if (stopped) cleanup();
          else stop = cleanup;
        }).catch(() => undefined);
      } catch {
        // A bridge that cannot register activation just never activates.
      }
      return () => {
        stopped = true;
        stop?.();
        stop = null;
      };
    },
  };
}

/** Pick the native bridge when the shell injected one, else the browser. */
export function resolveOsNotifier(scope: unknown = globalThis): OsNotifier {
  const injected = (scope as DesktopHostScope | null)?.__DIRGHA_DESKTOP__
    ?.notifications;
  return injected ? createDesktopNotifier(injected) : createBrowserNotifier();
}

export interface MemoryNotifier extends OsNotifier {
  readonly sent: OsNotificationRequest[];
  setPermission(permission: OsNotificationPermission): void;
  /** Simulates the user pressing a delivered notification. */
  activate(target: NotificationTarget): void;
  readonly listenerCount: number;
}

/** In-memory adapter for tests and previews; records what would be shown. */
export function createMemoryNotifier(
  initialPermission: OsNotificationPermission = "granted",
): MemoryNotifier {
  let permission = initialPermission;
  const sent: OsNotificationRequest[] = [];
  const listeners = new Set<(target: NotificationTarget) => void>();
  return {
    sent,
    get listenerCount() {
      return listeners.size;
    },
    permission: () => permission,
    setPermission(next) {
      permission = next;
    },
    async show(request) {
      if (permission === "denied") return "denied";
      if (permission === "unsupported") return "unsupported";
      sent.push(request);
      return "shown";
    },
    onClick(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    activate(target) {
      for (const listener of listeners) listener(target);
    },
  };
}

/**
 * Connectivity sources for the outbox.
 *
 * The queue only asks `isOnline()` before draining and optionally subscribes
 * so a reconnect, app resume or tab becoming visible triggers a replay.
 * Native shells can inject a plugin-shaped adapter; browsers fall back to
 * `navigator.onLine` plus `online`/`offline`/`visibilitychange` events.
 */

export interface Connectivity {
  isOnline(): boolean;
  subscribe?(listener: (online: boolean) => void): () => void;
}

/** Always-online source for environments without network state. */
export const alwaysOnline: Connectivity = {
  isOnline: () => true,
};

/** Deterministic source for tests and for airplane-mode simulation. */
export class ManualConnectivity implements Connectivity {
  private online: boolean;
  private readonly listeners = new Set<(online: boolean) => void>();

  constructor(initial = true) {
    this.online = initial;
  }

  isOnline(): boolean {
    return this.online;
  }

  setOnline(online: boolean): void {
    if (this.online === online) return;
    this.online = online;
    for (const listener of [...this.listeners]) listener(online);
  }

  subscribe(listener: (online: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Browser source. `navigator.onLine` is the floor; visibility changes also
 * notify because a backgrounded mobile WebView can miss `online` events.
 */
export function createBrowserConnectivity(target?: Window): Connectivity | null {
  const windowObject =
    target ?? (typeof window === "undefined" ? undefined : window);
  if (!windowObject) return null;
  const listeners = new Set<(online: boolean) => void>();
  const notify = () => {
    const online = windowObject.navigator.onLine;
    for (const listener of [...listeners]) listener(online);
  };
  const documentObject = windowObject.document;
  windowObject.addEventListener("online", notify);
  windowObject.addEventListener("offline", notify);
  documentObject?.addEventListener("visibilitychange", () => {
    if (documentObject.visibilityState === "visible") notify();
  });
  return {
    isOnline: () => windowObject.navigator.onLine,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Injectable platform adapters for the minimal Capacitor web shell.
 *
 * Capacitor plugins are detected lazily from the global bridge when present;
 * tests inject fakes directly and never load a native plugin. Browser
 * fallbacks stay dependency-free: app links arrive through `window.location`
 * (cold start) or the `dirgha:appUrlOpen` custom event (warm resume), and
 * connectivity follows `online`/`offline` events.
 */

import type { OutboundConnectivity } from "./offline-queue";
import type { ClipboardLike, ShareNavigatorLike } from "./share-sheet";

export const APP_URL_OPEN_EVENT = "dirgha:appUrlOpen";

export interface AppUrlEvent {
  url?: string;
}

export interface PluginListenerHandleLike {
  remove?: () => void | Promise<void>;
}

export interface CapacitorAppPluginLike {
  getLaunchUrl?: () =>
    | Promise<{ url?: string } | null | undefined>
    | { url?: string }
    | null
    | undefined;
  addListener?: (
    eventName: "appUrlOpen",
    handler: (event: AppUrlEvent) => void,
  ) => PluginListenerHandleLike | Promise<PluginListenerHandleLike | undefined> | undefined;
}

export interface DeepLinkAppAdapter {
  /** Reads the URL that launched the app, if any. */
  getLaunchUrl(): Promise<string | null>;
  /** Subscribes to warm resume links. Returns an idempotent unsubscribe. */
  subscribe(listener: (url: string) => void): () => void;
}

export interface BrowserWindowLike {
  location?: { href?: string };
  addEventListener?: (type: string, listener: (event: Event) => void) => void;
  removeEventListener?: (type: string, listener: (event: Event) => void) => void;
  Capacitor?: { Plugins?: { App?: unknown } };
}

export interface NavigatorOnlineLike {
  onLine?: boolean;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return Boolean(
    value && typeof (value as { then?: unknown }).then === "function",
  );
}

function removeHandle(handle: PluginListenerHandleLike): void {
  try {
    const result = handle.remove?.();
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    /* listener cleanup must never break teardown */
  }
}

/** Wraps the Capacitor App plugin's `appUrlOpen` API without importing it. */
export function createCapacitorDeepLinkAdapter(
  plugin: CapacitorAppPluginLike,
): DeepLinkAppAdapter {
  return {
    async getLaunchUrl(): Promise<string | null> {
      try {
        const launch = await plugin.getLaunchUrl?.();
        if (launch && typeof launch === "object" && typeof launch.url === "string") {
          return launch.url === "" ? null : launch.url;
        }
      } catch {
        /* fail closed: a missing launch URL simply means no cold link */
      }
      return null;
    },

    subscribe(listener: (url: string) => void): () => void {
      let active = true;
      const handles: PluginListenerHandleLike[] = [];
      let added: unknown;
      try {
        added = plugin.addListener?.("appUrlOpen", (event) => {
          if (!active) return;
          if (event && typeof event.url === "string" && event.url !== "") {
            listener(event.url);
          }
        });
      } catch {
        added = undefined;
      }

      if (isPromiseLike(added)) {
        void Promise.resolve(added)
          .then((handle) => {
            if (!handle || typeof handle !== "object") return;
            if (active) handles.push(handle as PluginListenerHandleLike);
            else removeHandle(handle as PluginListenerHandleLike);
          })
          .catch(() => {});
      } else if (added && typeof added === "object") {
        handles.push(added as PluginListenerHandleLike);
      }

      return () => {
        if (!active) return;
        active = false;
        for (const handle of handles.splice(0)) removeHandle(handle);
      };
    },
  };
}

function defaultWindow(): BrowserWindowLike | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as BrowserWindowLike);
}

/** Browser fallback: `window.location` launch URL plus custom event resume. */
export function createBrowserDeepLinkAdapter(
  win: BrowserWindowLike | undefined = defaultWindow(),
): DeepLinkAppAdapter {
  const readLaunch = (): string | null => {
    try {
      const href = win?.location?.href;
      if (typeof href === "string" && /^dirgha:/i.test(href)) return href;
    } catch {
      /* inaccessible location means no launch URL */
    }
    return null;
  };

  return {
    async getLaunchUrl(): Promise<string | null> {
      return readLaunch();
    },

    subscribe(listener: (url: string) => void): () => void {
      const target = win;
      if (!target || typeof target.addEventListener !== "function") return () => {};
      const handler = (event: Event): void => {
        const detail = (event as CustomEvent<unknown>).detail;
        let raw: unknown = detail;
        if (detail && typeof detail === "object" && "url" in detail) {
          raw = (detail as { url?: unknown }).url;
        }
        if (typeof raw === "string" && raw !== "") listener(raw);
      };
      try {
        target.addEventListener(APP_URL_OPEN_EVENT, handler);
      } catch {
        return () => {};
      }
      return () => {
        try {
          target.removeEventListener?.(APP_URL_OPEN_EVENT, handler);
        } catch {
          /* ignore listener cleanup failures */
        }
      };
    },
  };
}

function asCapacitorAppPlugin(
  value: unknown,
): CapacitorAppPluginLike | null {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    return null;
  }
  const candidate = value as {
    getLaunchUrl?: unknown;
    addListener?: unknown;
  };
  if (
    typeof candidate.getLaunchUrl === "function" ||
    typeof candidate.addListener === "function"
  ) {
    return candidate as CapacitorAppPluginLike;
  }
  return null;
}

/** Uses Capacitor's App plugin when it is on the bridge, else the browser. */
export function detectDeepLinkAppAdapter(
  win: BrowserWindowLike | undefined = defaultWindow(),
): DeepLinkAppAdapter {
  try {
    const plugin = asCapacitorAppPlugin(win?.Capacitor?.Plugins?.App);
    if (plugin) return createCapacitorDeepLinkAdapter(plugin);
  } catch {
    /* fall through to the browser adapter */
  }
  return createBrowserDeepLinkAdapter(win);
}

/** Connectivity backed by `navigator.onLine` and `online`/`offline` events. */
export function createBrowserConnectivity(
  win: BrowserWindowLike | undefined = defaultWindow(),
  nav: NavigatorOnlineLike | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as NavigatorOnlineLike),
): OutboundConnectivity {
  const readOnline = (): boolean => {
    try {
      if (nav && typeof nav.onLine === "boolean") return nav.onLine;
    } catch {
      /* treat an unreadable navigator as offline-safe? default true below */
    }
    return true;
  };

  return {
    isOnline: readOnline,
    subscribe(listener: (online: boolean) => void): () => void {
      const target = win;
      if (!target || typeof target.addEventListener !== "function") return () => {};
      const online = (): void => listener(true);
      const offline = (): void => listener(false);
      try {
        target.addEventListener("online", online);
        target.addEventListener("offline", offline);
      } catch {
        return () => {};
      }
      return () => {
        try {
          target.removeEventListener?.("online", online);
          target.removeEventListener?.("offline", offline);
        } catch {
          /* ignore listener cleanup failures */
        }
      };
    },
  };
}

export type ShareCapabilityMethod = "web-share" | "clipboard";

export interface ShareCapability {
  available: boolean;
  method: ShareCapabilityMethod | null;
  reason?: string;
}

/** Probes Web Share first, then the clipboard, never both at once. */
export function probeShareCapability(
  nav: ShareNavigatorLike | null | undefined,
  clipboard?: ClipboardLike | null,
): ShareCapability {
  const navTarget =
    nav === undefined
      ? typeof navigator === "undefined"
        ? null
        : (navigator as unknown as ShareNavigatorLike)
      : nav;
  if (navTarget && typeof navTarget.share === "function") {
    return { available: true, method: "web-share" };
  }
  const clip = clipboard ?? navTarget?.clipboard ?? null;
  if (clip && typeof clip.writeText === "function") {
    return { available: true, method: "clipboard" };
  }
  return {
    available: false,
    method: null,
    reason: "Sharing and copying are not available on this device.",
  };
}

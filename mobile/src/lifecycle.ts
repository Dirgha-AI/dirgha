/**
 * Injectable foreground/background lifecycle adapter.
 *
 * Browsers expose document.visibilityState; a native shell can supply an
 * app-state plugin-shaped object (for example a Capacitor App listener)
 * without adding a dependency to this module.
 */

import { removePluginListener } from "./plugin-handle";

export type LifecycleState = "active" | "background";

export interface AppLifecycleAdapter {
  getState(): LifecycleState;
  /** Subscribe to state changes. The current state is delivered immediately. */
  subscribe(listener: (state: LifecycleState) => void): () => void;
}

export interface VisibilityDocumentLike {
  visibilityState?: string;
  hidden?: boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface CapacitorAppPluginLike {
  addListener(
    eventName: "appStateChange",
    listener: (state: { isActive: boolean }) => void,
  ):
    | Promise<{ remove(): Promise<void> | void }>
    | { remove(): Promise<void> | void };
}

export interface LifecycleAdapterOptions {
  plugin?: CapacitorAppPluginLike | null;
  document?: VisibilityDocumentLike | null;
}

function readVisibilityState(doc: VisibilityDocumentLike | null | undefined): LifecycleState {
  if (!doc) return "active";
  if (doc.visibilityState === "hidden" || doc.hidden === true) return "background";
  return "active";
}

/** Browser/PWA fallback adapter using document visibility. */
export function createBrowserLifecycleAdapter(
  doc?: VisibilityDocumentLike | null,
): AppLifecycleAdapter {
  const resolvedDoc =
    doc ??
    (typeof document !== "undefined"
      ? (document as unknown as VisibilityDocumentLike)
      : null);

  const listeners = new Set<(state: LifecycleState) => void>();
  let state = readVisibilityState(resolvedDoc);

  const handleVisibility = () => {
    const next = readVisibilityState(resolvedDoc);
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener(state);
  };

  let attached = false;
  const attach = () => {
    if (attached || !resolvedDoc) return;
    resolvedDoc.addEventListener("visibilitychange", handleVisibility);
    attached = true;
  };
  const detach = () => {
    if (!attached || !resolvedDoc) return;
    resolvedDoc.removeEventListener("visibilitychange", handleVisibility);
    attached = false;
  };

  return {
    getState() {
      state = readVisibilityState(resolvedDoc);
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      attach();
      listener(this.getState());
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detach();
      };
    },
  };
}

/** Adapter over a native app-state plugin-shaped object. */
export function createCapacitorLifecycleAdapter(
  plugin: CapacitorAppPluginLike,
): AppLifecycleAdapter {
  let state: LifecycleState = "active";
  const listeners = new Set<(next: LifecycleState) => void>();
  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      let removed = false;
      let handle:
        | Promise<{ remove(): Promise<void> | void }>
        | { remove(): Promise<void> | void }
        | null = null;
      try {
        handle = plugin.addListener("appStateChange", (next) => {
          const resolved: LifecycleState = next?.isActive ? "active" : "background";
          if (resolved === state) return;
          state = resolved;
          for (const current of [...listeners]) current(state);
        });
      } catch {
        handle = null;
      }
      return () => {
        if (removed) return;
        removed = true;
        listeners.delete(listener);
        removePluginListener(handle);
      };
    },
  };
}

export function detectCapacitorAppPlugin(
  scope: { Capacitor?: { Plugins?: { App?: CapacitorAppPluginLike } } } | undefined =
    typeof globalThis !== "undefined"
      ? (globalThis as { Capacitor?: { Plugins?: { App?: CapacitorAppPluginLike } } })
      : undefined,
): CapacitorAppPluginLike | null {
  const plugin = scope?.Capacitor?.Plugins?.App;
  return plugin && typeof plugin.addListener === "function" ? plugin : null;
}

export function createLifecycleAdapter(
  options: LifecycleAdapterOptions = {},
): AppLifecycleAdapter {
  const plugin =
    options.plugin !== undefined
      ? options.plugin
      : detectCapacitorAppPluginSafely();
  if (plugin) return createCapacitorLifecycleAdapter(plugin);
  return createBrowserLifecycleAdapter(options.document);
}

function detectCapacitorAppPluginSafely(): CapacitorAppPluginLike | null {
  try {
    return detectCapacitorAppPlugin();
  } catch {
    return null;
  }
}

/** Deterministic in-memory lifecycle adapter for tests and simulations. */
export interface ManualLifecycleAdapter extends AppLifecycleAdapter {
  setState(state: LifecycleState): void;
}

export function createManualLifecycleAdapter(
  initial: LifecycleState = "active",
): ManualLifecycleAdapter {
  let state: LifecycleState = initial;
  const listeners = new Set<(next: LifecycleState) => void>();
  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    setState(next) {
      if (next === state) return;
      state = next;
      for (const listener of [...listeners]) listener(state);
    },
  };
}

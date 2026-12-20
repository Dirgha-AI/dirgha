/**
 * The one window lifecycle manager for this app window (DESK-27).
 *
 * The manager is a module singleton: the settings card, the shell and any
 * future "open in new window" affordance must see the same layout. Tests
 * pass their own manager instead. In a browser the platform degrades to the
 * single-window adapter and layout is kept in localStorage.
 */

import { useEffect, useSyncExternalStore } from "react";

import { WindowLifecycle } from "../../app/window/lifecycle";
import type { WindowLayoutView } from "../../app/window/lifecycle";
import type { WindowPlatform } from "../../app/window/platform";
import { createWindowPlatform } from "../../app/window/tauriPlatform";
import type { StateStore } from "../../app/window/types";

function memoryStore(): StateStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

function browserStore(): StateStore {
  try {
    if (typeof window === "undefined") return memoryStore();
    const storage = window.localStorage;
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    };
  } catch {
    // Storage can be unavailable (private mode, blocked cookies): keep the
    // session in memory rather than failing the settings page.
    return memoryStore();
  }
}

let shared: WindowLifecycle | null = null;
let sharedPlatform: WindowPlatform | null = null;
let sharedStore: StateStore | null = null;

/** The host adapter for this window, shared with target hydration. */
export function windowPlatform(): WindowPlatform {
  if (!sharedPlatform) sharedPlatform = createWindowPlatform();
  return sharedPlatform;
}

/** Durable storage for this window, shared with target hydration. */
export function windowStore(): StateStore {
  if (!sharedStore) sharedStore = browserStore();
  return sharedStore;
}

/** The manager shared by every surface in this window. */
export function windowLifecycle(): WindowLifecycle {
  if (!shared) {
    shared = new WindowLifecycle(windowPlatform(), windowStore());
  }
  return shared;
}

export interface WindowLifecycleController {
  lifecycle: WindowLifecycle;
  view: WindowLayoutView;
}

/** Subscribe a component to the layout and start the one-time restore. */
export function useWindowLifecycle(
  manager?: WindowLifecycle,
): WindowLifecycleController {
  const lifecycle = manager ?? windowLifecycle();
  const view = useSyncExternalStore(
    lifecycle.subscribe,
    lifecycle.getView,
    lifecycle.getView,
  );
  useEffect(() => {
    void lifecycle.ensureRestored();
  }, [lifecycle]);
  return { lifecycle, view };
}

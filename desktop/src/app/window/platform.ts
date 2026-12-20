/**
 * The window platform boundary (DESK-27).
 *
 * The lifecycle manager never touches a real window: it calls this narrow
 * adapter. The native adapter drives the Tauri window API; the browser
 * adapter is the graceful degradation — the web build manages one window,
 * so create/focus/close report that honestly instead of pretending a window
 * was opened. Tests inject their own fake.
 */

import { DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH } from "./types";
import type { DisplayInfo, WindowBounds } from "./types";
import type { WindowTarget } from "./targets";

export interface WindowOpenSpec {
  /** Stable host label; unique per window. */
  label: string;
  target: WindowTarget;
  bounds: WindowBounds | null;
  maximized: boolean;
  displayId: string | null;
  title: string;
}

export interface WindowOpenOutcome {
  label: string;
  /** False when the host did not create a window (single-window build, a
   * refused request, a duplicate label). */
  created: boolean;
  reason: string | null;
}

export interface WindowCapabilities {
  /** False on the web build: open/focus/close belong to the browser. */
  multiWindow: boolean;
  reason: string | null;
}

/** Everything the lifecycle manager needs from its host. */
export interface WindowPlatform {
  capabilities(): WindowCapabilities;
  /** Host label of the window running this code; null when the host has no
   * label. Optional so existing adapters and tests keep working. */
  currentWindowLabel?(): Promise<string | null>;
  listDisplays(): Promise<readonly DisplayInfo[]>;
  openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome>;
  focusWindow(label: string): Promise<boolean>;
  closeWindow(label: string): Promise<boolean>;
  /** Ask the user before discarding unsaved state. False means keep the
   * window open; a missing dialog must also answer false (fail closed). */
  confirmDiscard(message: string, title: string): Promise<boolean>;
  /** Quit the application after its last window closed. */
  quit(): Promise<void>;
}

export const WEB_SINGLE_WINDOW_REASON =
  "The browser build manages a single window; focus and close are handled " +
  "by the browser.";

/** True in the Tauri shell, which injects its IPC globals before any script
 * runs. A plain browser has none, even when served by the dev server. */
export function isTauriHost(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window === "object" &&
    "__TAURI_INTERNALS__" in window
  );
}

function browserDisplay(): DisplayInfo {
  const width =
    typeof window !== "undefined" && Number.isFinite(window.innerWidth) &&
    window.innerWidth > 0
      ? window.innerWidth
      : DEFAULT_WINDOW_WIDTH;
  const height =
    typeof window !== "undefined" && Number.isFinite(window.innerHeight) &&
    window.innerHeight > 0
      ? window.innerHeight
      : DEFAULT_WINDOW_HEIGHT;
  return {
    id: "browser",
    workArea: { x: 0, y: 0, width, height },
  };
}

/**
 * The web build's adapter. It adopts the browser's one window: opening a
 * target "degrades" to switching that window's target, focus is already the
 * browser tab, closing is owned by the browser, and unsaved confirmation
 * falls back to `window.confirm` (or false when no dialog exists).
 */
export function createWebWindowPlatform(): WindowPlatform {
  return {
    capabilities: () => ({ multiWindow: false, reason: WEB_SINGLE_WINDOW_REASON }),
    currentWindowLabel: async () => "main",
    listDisplays: async () => [browserDisplay()],
    openWindow: async (spec) => ({
      label: spec.label,
      created: false,
      reason: WEB_SINGLE_WINDOW_REASON,
    }),
    focusWindow: async () => false,
    closeWindow: async () => false,
    confirmDiscard: async (message) => {
      if (typeof window === "undefined") return false;
      if (typeof window.confirm !== "function") return false;
      return window.confirm(message);
    },
    quit: async () => undefined,
  };
}

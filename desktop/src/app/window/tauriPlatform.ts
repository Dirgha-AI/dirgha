/**
 * The native (Tauri v2) window platform adapter (DESK-27).
 *
 * The Tauri APIs are imported lazily inside each method, so importing this
 * module in a browser build loads nothing native and never fails. The
 * factory picks the native adapter only when the shell has injected its IPC
 * globals; every other surface gets the single-window web adapter.
 *
 * The lifecycle manager stays the only place that decides *which* windows
 * should exist; this file only carries out open/focus/close/quit and answers
 * what the host reports.
 */

import { confirmAction } from "../../platform/confirmAction";
import {
  createWebWindowPlatform,
  isTauriHost,
  type WindowCapabilities,
  type WindowOpenOutcome,
  type WindowOpenSpec,
  type WindowPlatform,
} from "./platform";
import { MIN_WINDOW_WIDTH, type DisplayInfo } from "./types";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "The window host refused the request.";
}

/** Monitors report physical pixels; window bounds are logical. Dividing by
 * the monitor scale factor is close enough on a uniform-DPI desktop, and a
 * mixed-DPI virtual desktop is corrected by the host on the next save. */
function logicalDisplay(monitor: {
  name: string | null;
  position: { x: number; y: number };
  size: { width: number; height: number };
  scaleFactor: number;
}): DisplayInfo {
  const scale = monitor.scaleFactor > 0 ? monitor.scaleFactor : 1;
  return {
    id: monitor.name ?? `${monitor.position.x},${monitor.position.y}`,
    workArea: {
      x: Math.round(monitor.position.x / scale),
      y: Math.round(monitor.position.y / scale),
      width: Math.round(monitor.size.width / scale),
      height: Math.round(monitor.size.height / scale),
    },
  };
}

export function createTauriWindowPlatform(): WindowPlatform {
  return {
    capabilities: (): WindowCapabilities => ({
      multiWindow: true,
      reason: null,
    }),

    async currentWindowLabel(): Promise<string | null> {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const label = getCurrentWindow().label;
        return typeof label === "string" && label.length > 0 ? label : null;
      } catch {
        return null;
      }
    },

    async listDisplays(): Promise<readonly DisplayInfo[]> {
      const { availableMonitors } = await import("@tauri-apps/api/window");
      const monitors = await availableMonitors();
      const displays = monitors.map(logicalDisplay);
      return displays.length > 0 ? displays : [];
    },

    async openWindow(spec: WindowOpenSpec): Promise<WindowOpenOutcome> {
      try {
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        new WebviewWindow(spec.label, {
          url: "/",
          title: spec.title,
          width: spec.bounds?.width,
          height: spec.bounds?.height,
          x: spec.bounds?.x,
          y: spec.bounds?.y,
          maximized: spec.maximized,
          minWidth: MIN_WINDOW_WIDTH,
          resizable: true,
        });
        return { label: spec.label, created: true, reason: null };
      } catch (error) {
        return { label: spec.label, created: false, reason: errorMessage(error) };
      }
    },

    async focusWindow(label: string): Promise<boolean> {
      try {
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        const view = await WebviewWindow.getByLabel(label);
        if (!view) return false;
        await view.setFocus();
        return true;
      } catch {
        return false;
      }
    },

    async closeWindow(label: string): Promise<boolean> {
      try {
        const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
        const view = await WebviewWindow.getByLabel(label);
        if (!view) return false;
        await view.close();
        return true;
      } catch {
        return false;
      }
    },

    confirmDiscard: (message, title) =>
      confirmAction(message, {
        title,
        kind: "warning",
        confirmLabel: "Discard and close",
        cancelLabel: "Keep open",
        destructive: true,
      }),

    async quit(): Promise<void> {
      const { exit } = await import("@tauri-apps/plugin-process");
      await exit(0);
    },
  };
}

/**
 * The platform for this build. A browser (dev server, web build, tests)
 * gets the web adapter and degrades gracefully; the Tauri shell gets the
 * native adapter.
 */
export function createWindowPlatform(): WindowPlatform {
  return isTauriHost() ? createTauriWindowPlatform() : createWebWindowPlatform();
}

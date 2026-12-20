/**
 * The persisted multi-window layout (DESK-27).
 *
 * One versioned snapshot holds every window's target, bounds/maximized/
 * display, the active window and the last-window setting. Parsing is
 * deliberately strict: a missing, corrupt, duplicate-label or foreign-version
 * snapshot returns null so the caller restores a fresh session instead of
 * half-reading state.
 */

import { parseWindowTarget, type WindowTarget } from "./targets";
import { normalizeWindowState } from "./windowState";
import type { DisplayInfo, WindowState } from "./types";

export const WINDOW_LAYOUT_KEY = "dirgha.desktop.windowLayout.v1";

export const LAYOUT_VERSION = 1;

export type LastWindowBehavior = "quit" | "keep";

/** Keeping the app alive is the default: running agents and pending
 * approvals are not interrupted by closing the last window. */
export const DEFAULT_LAST_WINDOW_BEHAVIOR: LastWindowBehavior = "keep";

export interface StoredWindow {
  label: string;
  target: WindowTarget;
  state: WindowState;
}

export interface StoredLayout {
  version: typeof LAYOUT_VERSION;
  windows: StoredWindow[];
  activeLabel: string | null;
  behavior: LastWindowBehavior;
  savedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLayoutSnapshot(
  raw: string | null,
  displays: readonly DisplayInfo[],
): StoredLayout | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== LAYOUT_VERSION) return null;
  if (!Array.isArray(value.windows)) return null;
  const windows: StoredWindow[] = [];
  const labels = new Set<string>();
  for (const candidate of value.windows) {
    if (
      !isRecord(candidate) ||
      typeof candidate.label !== "string" ||
      candidate.label.length === 0 ||
      labels.has(candidate.label) ||
      !isRecord(candidate.state)
    ) {
      return null;
    }
    const target = parseWindowTarget(candidate.target);
    if (!target) return null;
    labels.add(candidate.label);
    windows.push({
      label: candidate.label,
      target,
      state: normalizeWindowState(candidate.state, displays),
    });
  }
  const behavior: LastWindowBehavior =
    value.behavior === "quit" || value.behavior === "keep"
      ? value.behavior
      : DEFAULT_LAST_WINDOW_BEHAVIOR;
  const activeLabel =
    typeof value.activeLabel === "string" && labels.has(value.activeLabel)
      ? value.activeLabel
      : (windows[0]?.label ?? null);
  return {
    version: LAYOUT_VERSION,
    windows,
    activeLabel,
    behavior,
    savedAt: typeof value.savedAt === "string" ? value.savedAt : "",
  };
}

export function buildLayoutSnapshot(
  windows: StoredWindow[],
  activeLabel: string | null,
  behavior: LastWindowBehavior,
  savedAt: string,
): StoredLayout {
  return {
    version: LAYOUT_VERSION,
    windows: windows.map((window) => ({
      label: window.label,
      target: window.target,
      state: {
        bounds: { ...window.state.bounds },
        maximized: window.state.maximized,
        displayId: window.state.displayId,
      },
    })),
    activeLabel,
    behavior,
    savedAt,
  };
}

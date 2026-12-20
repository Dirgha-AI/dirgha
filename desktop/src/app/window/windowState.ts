import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_WIDTH,
  WINDOW_STATE_KEY,
  type DisplayInfo,
  type Rect,
  type StateStore,
  type WindowBounds,
  type WindowState,
} from "./types";

/** How much of the window must stay on a display to count as reachable:
 * enough for the title bar to be grabbed and dragged back. */
const MIN_VISIBLE_WIDTH = 64;
const MIN_VISIBLE_HEIGHT = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value)
    : null;
}

function parseBounds(value: unknown): WindowBounds | null {
  if (!isRecord(value)) return null;
  const x = finite(value.x);
  const y = finite(value.y);
  const width = finite(value.width);
  const height = finite(value.height);
  if (x === null || y === null || width === null || height === null) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function overlap(bounds: WindowBounds, area: Rect): { width: number; height: number } {
  return {
    width: Math.max(
      0,
      Math.min(bounds.x + bounds.width, area.x + area.width) -
        Math.max(bounds.x, area.x),
    ),
    height: Math.max(
      0,
      Math.min(bounds.y + bounds.height, area.y + area.height) -
        Math.max(bounds.y, area.y),
    ),
  };
}

/** Whether enough of the window is on this display to be seen and moved. */
export function isReachableOn(
  bounds: WindowBounds,
  display: DisplayInfo,
): boolean {
  const visible = overlap(bounds, display.workArea);
  return (
    visible.width >= Math.min(MIN_VISIBLE_WIDTH, bounds.width) &&
    visible.height >= Math.min(MIN_VISIBLE_HEIGHT, bounds.height)
  );
}

/** The display the window is most on, if any. */
export function displayForBounds(
  bounds: WindowBounds,
  displays: readonly DisplayInfo[],
): DisplayInfo | null {
  let best: DisplayInfo | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const visible = overlap(bounds, display.workArea);
    const area = visible.width * visible.height;
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

/** Keep the window inside the work area without making it narrower than the
 * minimum, even on a display smaller than that minimum. */
export function clampBounds(bounds: WindowBounds, area: Rect): WindowBounds {
  const width = Math.min(
    Math.max(bounds.width, MIN_WINDOW_WIDTH),
    Math.max(area.width, MIN_WINDOW_WIDTH),
  );
  const height = Math.min(Math.max(bounds.height, 1), Math.max(area.height, 1));
  const maxX = Math.max(area.x, area.x + area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - height);
  return {
    x: Math.min(Math.max(bounds.x, area.x), maxX),
    y: Math.min(Math.max(bounds.y, area.y), maxY),
    width,
    height,
  };
}

/** A window centered on the first display (the platform's primary). */
export function defaultWindowState(
  displays: readonly DisplayInfo[],
): WindowState {
  const display = displays[0];
  const area: Rect = display?.workArea ?? {
    x: 0,
    y: 0,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
  };
  const width = Math.min(DEFAULT_WINDOW_WIDTH, Math.max(area.width, MIN_WINDOW_WIDTH));
  const height = Math.min(DEFAULT_WINDOW_HEIGHT, Math.max(area.height, 1));
  const centered = {
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
  };
  return {
    bounds: clampBounds(centered, area),
    maximized: false,
    displayId: display?.id ?? null,
  };
}

/**
 * Turn persisted state into something the current displays can show.
 *
 * - Bounds that no longer touch any display (a monitor was unplugged, the
 *   resolution changed) are reset to a centered default.
 * - Bounds that are partly off-screen are moved back onto the display they
 *   are most on.
 * - Width never goes below MIN_WINDOW_WIDTH, even on a smaller display.
 * - A maximized window stays maximized, on a display that still exists.
 */
export function normalizeWindowState(
  raw: unknown,
  displays: readonly DisplayInfo[],
): WindowState {
  const fallback = defaultWindowState(displays);
  if (!isRecord(raw)) return fallback;
  const saved = parseBounds(raw.bounds);
  const maximized = raw.maximized === true;
  if (!saved) {
    return maximized ? { ...fallback, maximized } : fallback;
  }

  const wantedDisplay =
    typeof raw.displayId === "string"
      ? displays.find((display) => display.id === raw.displayId) ?? null
      : null;
  const reachable = displays.some((display) => isReachableOn(saved, display));
  if (!reachable) {
    // Off-screen: reopen on the display it was last on, if that still exists.
    const target = wantedDisplay ?? displays[0] ?? null;
    const area: Rect = target?.workArea ?? {
      x: 0,
      y: 0,
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
    };
    return {
      bounds: clampBounds(
        {
          ...saved,
          x: area.x + Math.floor((area.width - saved.width) / 2),
          y: area.y + Math.floor((area.height - saved.height) / 2),
        },
        area,
      ),
      maximized,
      displayId: target?.id ?? null,
    };
  }

  const display = wantedDisplay && isReachableOn(saved, wantedDisplay)
    ? wantedDisplay
    : displayForBounds(saved, displays)!;
  return {
    bounds: clampBounds(saved, display.workArea),
    maximized,
    displayId: display.id,
  };
}

/** Read the saved window state, falling back to defaults for missing or
 * corrupt data instead of failing the launch. */
export function restoreWindowState(
  store: StateStore,
  displays: readonly DisplayInfo[],
): WindowState {
  let raw: unknown = null;
  try {
    const stored = store.getItem(WINDOW_STATE_KEY);
    raw = stored === null ? null : JSON.parse(stored);
  } catch {
    // A corrupt entry is not worth a crash; the next save replaces it.
    raw = null;
  }
  return normalizeWindowState(raw, displays);
}

export function saveWindowState(store: StateStore, state: WindowState): void {
  store.setItem(WINDOW_STATE_KEY, JSON.stringify(state));
}

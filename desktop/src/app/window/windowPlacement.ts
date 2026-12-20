/**
 * Window placement helpers (DESK-27): where a new window opens and what it
 * is called. Kept pure so the manager stays about decisions, not geometry.
 */

import { clampBounds, defaultWindowState } from "./windowState";
import type { DisplayInfo, WindowState } from "./types";

/** Offset each new window by 24px, but never move it off the display. */
export function cascadeWindowState(
  displays: readonly DisplayInfo[],
  index: number,
): WindowState {
  const base = defaultWindowState(displays);
  const area = displays[0]?.workArea ?? {
    x: base.bounds.x,
    y: base.bounds.y,
    width: base.bounds.width,
    height: base.bounds.height,
  };
  const offset = 24 * (index % 8);
  return {
    ...base,
    bounds: clampBounds(
      {
        ...base.bounds,
        x: base.bounds.x + offset,
        y: base.bounds.y + offset,
      },
      area,
    ),
  };
}

/** First `win-N` label the host is not already using. */
export function nextWindowLabel(labels: readonly string[]): string {
  const used = new Set(labels);
  let index = labels.length + 1;
  while (used.has(`win-${index}`)) index += 1;
  return `win-${index}`;
}

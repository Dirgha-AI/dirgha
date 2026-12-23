/**
 * Paste-collapse model.
 *
 * When a single keystroke tick grows the buffer by a large margin, the
 * pasted block is hidden behind a `[N lines pasted]` placeholder so the
 * prompt stays legible. Ctrl+E toggles expansion.
 *
 * This module is pure (no React, no Ink) so the CLI config loader can
 * validate `input.pasteCollapse` without pulling the TUI in; the view lives
 * in `ink/components/PasteCollapse.tsx`.
 */

// A single keypress inserts at most one char per tick, so only deltas
// above these thresholds signal a paste (or large terminal chunk replay).
// These are the defaults; `input.pasteCollapse` in config.json overrides them.
export const PASTE_LINE_THRESHOLD = 2;
export const PASTE_CHAR_THRESHOLD = 50;

export const PASTE_CHAR_THRESHOLD_MAX = 100_000;
export const PASTE_LINE_THRESHOLD_MAX = 1_000;

export interface PasteThresholds {
  /** Added characters in one tick that count as a paste. */
  charThreshold: number;
  /** Added lines in one tick that count as a paste. */
  lineThreshold: number;
}

export const DEFAULT_PASTE_THRESHOLDS: PasteThresholds = {
  charThreshold: PASTE_CHAR_THRESHOLD,
  lineThreshold: PASTE_LINE_THRESHOLD,
};

export interface PasteSegment {
  start: number;
  end: number;
  lines: number;
  chars: number;
}

function clampThreshold(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < 1) return 1;
  return Math.min(max, rounded);
}

/**
 * Resolve `input.pasteCollapse` into usable thresholds. Hand-edited values
 * are clamped rather than trusted, so a 0 threshold cannot collapse every
 * keystroke and a huge one cannot disable collapse by accident.
 */
export function resolvePasteThresholds(
  partial?: { charThreshold?: unknown; lineThreshold?: unknown } | null,
): PasteThresholds {
  return {
    charThreshold: clampThreshold(
      partial?.charThreshold,
      DEFAULT_PASTE_THRESHOLDS.charThreshold,
      PASTE_CHAR_THRESHOLD_MAX,
    ),
    lineThreshold: clampThreshold(
      partial?.lineThreshold,
      DEFAULT_PASTE_THRESHOLDS.lineThreshold,
      PASTE_LINE_THRESHOLD_MAX,
    ),
  };
}

/**
 * Returns a segment describing a just-pasted block when the delta between
 * two consecutive buffer values looks like a paste. Returns null when the
 * change looks like ordinary typing.
 */
export function detectPaste(
  prev: string,
  next: string,
  thresholds: PasteThresholds = DEFAULT_PASTE_THRESHOLDS,
): PasteSegment | null {
  if (
    next.length - prev.length < thresholds.charThreshold &&
    countLines(next) - countLines(prev) < thresholds.lineThreshold
  ) {
    return null;
  }
  // Locate the insertion point by finding the longest common prefix + suffix.
  let prefix = 0;
  while (
    prefix < prev.length &&
    prefix < next.length &&
    prev[prefix] === next[prefix]
  )
    prefix += 1;
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix += 1;
  const start = prefix;
  const end = next.length - suffix;
  if (end <= start) return null;
  const inserted = next.slice(start, end);
  return {
    start,
    end,
    lines: countLines(inserted),
    chars: inserted.length,
  };
}

export function countLines(s: string): number {
  if (s === "") return 0;
  let n = 1;
  for (let i = 0; i < s.length; i += 1) if (s[i] === "\n") n += 1;
  return n;
}

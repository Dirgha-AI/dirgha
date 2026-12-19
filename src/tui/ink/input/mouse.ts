/**
 * Opt-in mouse support + scroll tuning.
 *
 * Mouse reporting is OFF by default: enabling it takes over click/drag
 * handling and breaks native terminal text selection unless the terminal
 * supports bypass modifiers. Users opt in through config:
 *
 *   { "input": { "mouse": { "enabled": true, "scrollSpeed": 3,
 *                           "scrollAcceleration": 1.5 } } }
 */

export interface MouseConfig {
  /** Mouse reporting is opt-in; default false. */
  enabled: boolean;
  /** Lines scrolled per wheel tick (1..50, default 3). */
  scrollSpeed: number;
  /** Per-consecutive-tick multiplier (1 = off, max 10, default 1). */
  scrollAcceleration: number;
}

export const DEFAULT_MOUSE_CONFIG: MouseConfig = {
  enabled: false,
  scrollSpeed: 3,
  scrollAcceleration: 1,
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function resolveMouseConfig(
  partial?: Partial<MouseConfig> | null,
): MouseConfig {
  if (!partial || typeof partial !== "object") {
    return { ...DEFAULT_MOUSE_CONFIG };
  }
  return {
    enabled: partial.enabled === true,
    scrollSpeed: clampInt(
      partial.scrollSpeed,
      DEFAULT_MOUSE_CONFIG.scrollSpeed,
      1,
      50,
    ),
    scrollAcceleration: clampNumber(
      partial.scrollAcceleration,
      DEFAULT_MOUSE_CONFIG.scrollAcceleration,
      1,
      10,
    ),
  };
}

/**
 * Enable xterm mouse press/release + SGR coordinates. Kept as a helper so
 * callers only emit escape sequences when the resolved config opts in.
 */
export const MOUSE_ENABLE_SEQUENCE = "\x1b[?1000h\x1b[?1006h";
export const MOUSE_DISABLE_SEQUENCE = "\x1b[?1000l\x1b[?1006l";

export function mouseEnableSequence(cfg: Partial<MouseConfig> | null): string {
  return resolveMouseConfig(cfg).enabled ? MOUSE_ENABLE_SEQUENCE : "";
}

export function mouseDisableSequence(cfg: Partial<MouseConfig> | null): string {
  return resolveMouseConfig(cfg).enabled ? MOUSE_DISABLE_SEQUENCE : "";
}

/**
 * Lines to scroll for a wheel event after `consecutiveTicks` rapid ticks.
 * Acceleration compounds from the base speed and caps the exponent so a
 * stuck wheel cannot jump hundreds of lines at once.
 */
export function scrollLinesForWheel(
  cfg: Partial<MouseConfig> | null,
  consecutiveTicks: number = 1,
): number {
  const resolved = resolveMouseConfig(cfg);
  const ticks = Math.max(1, Math.floor(consecutiveTicks));
  if (resolved.scrollAcceleration <= 1 || ticks <= 1) {
    return resolved.scrollSpeed;
  }
  const exponent = Math.min(ticks - 1, 5);
  return Math.round(
    resolved.scrollSpeed * Math.pow(resolved.scrollAcceleration, exponent),
  );
}

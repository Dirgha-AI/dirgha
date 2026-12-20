/**
 * Coercion primitives for the desktop settings schema.
 *
 * Every validator in `schema.ts` is total: hostile storage (a string where a
 * number belongs, a 5,000 % width, a 40-key map) becomes a usable value and
 * never an exception. These are the four shapes the settings take — a number
 * in a range, a member of an enumerated set, short free text, a boolean, and
 * a string→string map — written once so a feature module and the schema
 * cannot disagree about the rule.
 */

export function clampInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function freeText(value: unknown, fallback = "", max = 200): string {
  return typeof value === "string" ? value.trim().slice(0, max) : fallback;
}

export function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** "HH:MM" on a 24-hour clock, or the fallback when the text is not a time. */
export function clockTime(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return fallback;
  return value.trim();
}

/** A string→string map with bounded keys and values (keybinding overrides). */
export function stringMap(value: unknown, maxEntries = 200): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        entry[0].length > 0 &&
        entry[0].length <= 120 &&
        entry[1].length <= 64,
    )
    .slice(0, maxEntries)
    .map(([key, chord]) => [key.trim(), chord.trim()]);
  return Object.fromEntries(entries);
}

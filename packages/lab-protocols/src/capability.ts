/**
 * Capability reference parsing.
 *
 * Catalog entries and test workcells describe capabilities as
 * `instrument_id:action`, the same pair the compiler resolves from a protocol
 * step's `instrument` and `action` fields.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface CapabilityRef {
  readonly instrument_id: string;
  readonly action: string;
}

export function formatCapabilityRef(instrumentId: string, action: string): string {
  return `${instrumentId}:${action}`;
}

/** Return the parsed reference, or null when the value is not exactly `instrument_id:action`. */
export function parseCapabilityRef(value: unknown): CapabilityRef | null {
  if (typeof value !== "string") return null;
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) return null;
  // Exactly one separator: neither side may contain another colon.
  if (value.indexOf(":", separator + 1) !== -1) return null;
  const instrument_id = value.slice(0, separator);
  const action = value.slice(separator + 1);
  if (instrument_id.trim() === "" || action.trim() === "") return null;
  return { instrument_id, action };
}

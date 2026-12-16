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
export declare function formatCapabilityRef(instrumentId: string, action: string): string;
/** Return the parsed reference, or null when the value is not exactly `instrument_id:action`. */
export declare function parseCapabilityRef(value: unknown): CapabilityRef | null;

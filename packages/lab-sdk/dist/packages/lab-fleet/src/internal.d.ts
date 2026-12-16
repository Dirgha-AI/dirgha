/** Internal validation, timestamp and snapshot helpers shared by fleet modules. */
/** A caller-supplied clock value. Deterministic callers pass an ISO string. */
export type FleetNow = string | number | Date;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isNonEmptyString(value: unknown): value is string;
export declare function isTimestamp(value: unknown): value is string;
export declare function timestampMs(value: unknown, field: string): number;
export declare function nowMs(value: FleetNow): number;
/** Normalize an injected clock value to a canonical ISO-8601 UTC timestamp. */
export declare function toIsoTimestamp(value: FleetNow, field?: string): string;
export declare function snapshot<T>(value: T): T;
export declare function compareStrings(left: string, right: string): number;
export declare function errorMessage(error: unknown): string;

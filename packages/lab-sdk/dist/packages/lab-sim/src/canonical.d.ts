/**
 * Canonical JSON, deterministic hashing and defensive snapshot helpers shared
 * by the lab simulator and workcell twin.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isNonEmptyString(value: unknown): value is string;
export declare function isNonNegativeNumber(value: unknown): value is number;
/** JSON-compatible, acyclic data with finite numbers and no undefined values. */
export declare function isCanonicalJson(value: unknown, ancestors?: Set<object>): boolean;
/** Recursively sort object keys; arrays retain their input order. */
export declare function canonicalJson(value: unknown): string;
export declare function sha256Hex(value: string): string;
export declare function clone<T>(value: T, seen?: WeakMap<object, unknown>): T;

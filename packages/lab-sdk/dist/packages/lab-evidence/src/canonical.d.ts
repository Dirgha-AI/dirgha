/**
 * Strict, deterministic JSON and SHA-256 helpers for campaign evidence.
 *
 * Object keys are sorted by UTF-16 code units, matching JSON.stringify's
 * default ordering. Only JSON values are accepted: undefined, bigint, symbol,
 * functions, non-finite numbers, sparse arrays and class instances are refused.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
/** Serialize a JSON value deterministically, or throw rather than lose data. */
export declare function canonicalJson(value: unknown, path?: string): string;
export declare function canonicalSnapshot<T>(value: T, path: string): T;
export declare function sha256(input: string | Uint8Array): string;
export declare function sha256CanonicalJson(value: unknown, path?: string): string;
export declare function deepFreeze<T>(value: T): T;

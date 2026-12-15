/**
 * Strict, deterministic JSON and SHA-256 helpers for campaign evidence.
 *
 * Object keys are sorted by UTF-16 code units, matching JSON.stringify's
 * default ordering. Only JSON values are accepted: undefined, bigint, symbol,
 * functions, non-finite numbers, sparse arrays and class instances are refused.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function canonicalize(value: unknown, path: string, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} must contain only finite numbers`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") throw new Error(`${path} contains a non-JSON value`);
  if (ancestors.has(value)) throw new Error(`${path} must not contain cycles`);

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result: JsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new Error(`${path}[${index}] is a sparse array entry`);
        }
        result.push(canonicalize(value[index], `${path}[${index}]`, ancestors));
      }
      return result;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${path} must contain only plain JSON objects`);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`${path} must not contain symbol keys`);
    }

    const record = value as Record<string, unknown>;
    const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const key of Object.keys(record).sort()) {
      result[key] = canonicalize(record[key], `${path}.${key}`, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/** Serialize a JSON value deterministically, or throw rather than lose data. */
export function canonicalJson(value: unknown, path = "value"): string {
  return JSON.stringify(canonicalize(value, path, new Set()));
}

export function canonicalSnapshot<T>(value: T, path: string): T {
  // JSON.parse restores ordinary objects while preserving special keys such as
  // __proto__ as own data properties rather than prototype mutations.
  return JSON.parse(canonicalJson(value, path)) as T;
}

export function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256CanonicalJson(value: unknown, path = "value"): string {
  return sha256(canonicalJson(value, path));
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

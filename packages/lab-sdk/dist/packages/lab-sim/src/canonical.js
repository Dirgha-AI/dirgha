/**
 * Canonical JSON, deterministic hashing and defensive snapshot helpers shared
 * by the lab simulator and workcell twin.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { createHash } from "node:crypto";
export function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
export function isNonNegativeNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
/** JSON-compatible, acyclic data with finite numbers and no undefined values. */
export function isCanonicalJson(value, ancestors = new Set()) {
    if (value === null || typeof value === "string" || typeof value === "boolean")
        return true;
    if (typeof value === "number")
        return Number.isFinite(value);
    if (typeof value !== "object" || ancestors.has(value))
        return false;
    ancestors.add(value);
    const record = value;
    const valid = Array.isArray(value)
        ? value.every((entry) => isCanonicalJson(entry, ancestors))
        : Object.keys(record).every((key) => record[key] !== undefined && isCanonicalJson(record[key], ancestors));
    ancestors.delete(value);
    return valid;
}
/** Recursively sort object keys; arrays retain their input order. */
export function canonicalJson(value) {
    if (!isCanonicalJson(value))
        throw new TypeError("value must be finite, acyclic JSON data");
    function normalize(entry) {
        if (entry === null || typeof entry !== "object")
            return entry;
        if (Array.isArray(entry))
            return entry.map(normalize);
        const record = entry;
        return Object.fromEntries(Object.keys(record)
            .sort()
            .map((key) => [key, normalize(record[key])]));
    }
    return JSON.stringify(normalize(value));
}
export function sha256Hex(value) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
export function clone(value, seen = new WeakMap()) {
    // Snapshot without throwing on malformed runtime inputs. Validation rejects
    // non-JSON values before they can reach the event trace or report.
    if (value === null || typeof value !== "object")
        return value;
    if (seen.has(value))
        return seen.get(value);
    if (Array.isArray(value)) {
        const copy = [];
        seen.set(value, copy);
        for (const entry of value)
            copy.push(clone(entry, seen));
        return copy;
    }
    const copy = {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value)) {
        Object.defineProperty(copy, key, {
            value: clone(entry, seen), enumerable: true, configurable: true, writable: true,
        });
    }
    return copy;
}

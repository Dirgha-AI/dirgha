/**
 * Canonical JSON, hashing and freezing helpers shared by the ELN package.
 * Reuses the strict canonicalizer from @dirgha/lab-evidence.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { canonicalJson, sha256CanonicalJson } from "../../lab-evidence/src/canonical.js";
import type { JsonValue } from "../../lab-evidence/src/canonical.js";

export { canonicalJson, sha256CanonicalJson };
export type { JsonValue };

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** Deep snapshot through canonical JSON; rejects non-JSON values. */
export function snapshot<T>(value: unknown, path = "value"): T {
  return deepFreeze(JSON.parse(canonicalJson(value, path)) as T);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Strict ISO-8601 UTC timestamp emitted by Date#toISOString. */
export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/** Hash a signing component with actor and domain separation; plaintext is never stored. */
export function componentDigest(actorId: string, component: string, index: 0 | 1): string {
  return sha256Hex(`dirgha.lab.eln-signature-component/1\u0000${index}\u0000${actorId}\u0000${component}`);
}

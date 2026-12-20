/**
 * Canonical JSON, hashing and freezing helpers shared by the ELN package.
 * Reuses the strict canonicalizer from @dirgha/lab-evidence.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { canonicalJson, sha256CanonicalJson } from "../../lab-evidence/src/canonical.js";
import type { JsonValue } from "../../lab-evidence/src/canonical.js";
export { canonicalJson, sha256CanonicalJson };
export type { JsonValue };
export declare function sha256Hex(input: string | Uint8Array): string;
export declare function deepFreeze<T>(value: T): T;
/** Deep snapshot through canonical JSON; rejects non-JSON values. */
export declare function snapshot<T>(value: unknown, path?: string): T;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function isNonEmptyString(value: unknown): value is string;
export declare function isSha256Hex(value: unknown): value is string;
/** Strict ISO-8601 UTC timestamp emitted by Date#toISOString. */
export declare function isIsoTimestamp(value: unknown): value is string;
/** Hash a signing component with actor and domain separation; plaintext is never stored. */
export declare function componentDigest(actorId: string, component: string, index: 0 | 1): string;

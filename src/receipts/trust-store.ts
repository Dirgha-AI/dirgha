/**
 * Offline trust-store and resolver hook for Dirgha Receipts.
 *
 * Canonical receipts carry `key_id` and never embed a public key. Verification
 * resolves `key_id` through a `ReceiptKeyResolver` callback. Dirgha ID (UN2)
 * plugs in by returning `{ keyId, publicKey, status, algorithm }` records from
 * its trust store; this module does not depend on UN2 and also ships a small
 * reference store for offline verification and frozen conformance vectors.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { decodeBase64Strict, isRecord, publicKeyRawBytes, sha256Hex, type CryptoKeyInput } from "./canonical.js";
import { ALGORITHM_ED25519, TRUST_STORE_SCHEMA } from "./schema.js";

export type KeyStatus = "active" | "revoked";

/**
 * Clock-policy reason codes. Shared verbatim with the Rust verifier
 * (`ReceiptError::reason` / `TrustResolveError::reason`) so one vector corpus
 * can assert the same rejection in both engines.
 */
export const KEY_NOT_YET_VALID = "key_not_yet_valid";
export const KEY_REVOKED = "key_revoked";
export const INVALID_KEY_TIMESTAMP = "invalid_key_timestamp";
export const INVALID_CLOCK = "invalid_clock";

/** Key record returned by a resolver callback (the Dirgha ID UN2 seam). */
export interface ReceiptKeyRecord {
  keyId: string;
  publicKey: CryptoKeyInput;
  algorithm?: string;
  status?: KeyStatus;
  revokedAt?: string | null;
  notBefore?: string | null;
}

/**
 * Resolver callback: `lookup(keyId)` is required. `findByPublicKey` lets the
 * legacy embedded-key dialects resolve against trusted key material, and
 * `list` lets key-id-less legacy records match an active/revoked key.
 */
export interface ReceiptKeyResolver {
  (keyId: string): ReceiptKeyRecord | null | undefined;
  findByPublicKey?: (rawPublicKey: Uint8Array) => ReceiptKeyRecord | null | undefined;
  list?: () => ReceiptKeyRecord[];
}

export interface ReceiptKeyLookup {
  lookup(keyId: string): ReceiptKeyRecord | null | undefined;
  findByPublicKey?: (rawPublicKey: Uint8Array) => ReceiptKeyRecord | null | undefined;
  list?: () => ReceiptKeyRecord[];
}

export type ReceiptKeyResolverInput = ReceiptKeyResolver | ReceiptKeyLookup;

/** Build a resolver callback around a Dirgha ID style lookup object. */
export function keyResolverFromLookup(
  lookup: (keyId: string) => ReceiptKeyRecord | null | undefined,
  extras: {
    findByPublicKey?: (rawPublicKey: Uint8Array) => ReceiptKeyRecord | null | undefined;
    list?: () => ReceiptKeyRecord[];
  } = {},
): ReceiptKeyResolver {
  const resolver = ((keyId: string) => lookup(keyId)) as ReceiptKeyResolver;
  if (extras.findByPublicKey) resolver.findByPublicKey = extras.findByPublicKey;
  if (extras.list) resolver.list = extras.list;
  return resolver;
}

/** Normalize either a callback or a lookup object into one resolver. */
export function normalizeKeyResolver(
  input: ReceiptKeyResolverInput | null | undefined,
): ReceiptKeyResolver | null {
  if (!input) return null;
  if (typeof input === "function") return input;
  return keyResolverFromLookup(
    (keyId) => input.lookup(keyId),
    {
      ...(input.findByPublicKey ? { findByPublicKey: (raw) => input.findByPublicKey!(raw) } : {}),
      ...(input.list ? { list: () => input.list!() } : {}),
    },
  );
}

const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse an RFC 3339 timestamp to integer microseconds since the Unix epoch.
 *
 * Accepted form: `YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`. The fraction is
 * truncated to six digits (microseconds); leap seconds (`:60`) and out-of-range
 * dates are rejected. Returns `null` for anything malformed, so callers fail
 * closed instead of guessing. The Rust `parse_timestamp_micros` is the exact
 * mirror.
 */
export function parseTimestampMicros(value: string): number | null {
  const match = TIMESTAMP_RE.exec(value);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionText = match[7] ?? "";
  const zone = match[8];
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetSeconds = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    offsetSeconds = sign * (offsetHours * 3600 + offsetMinutes * 60);
  }
  const fraction = Number(fractionText.padEnd(6, "0").slice(0, 6));
  const seconds =
    daysFromCivil(year, month, day) * 86400 +
    hour * 3600 +
    minute * 60 +
    second -
    offsetSeconds;
  return seconds * 1_000_000 + fraction;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  const lengths = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[month - 1]!;
}

/** Days since 1970-01-01 for a proleptic Gregorian date (Hinnant's algorithm). */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/**
 * Resolve an injected verification clock to microseconds. `Date` uses its
 * millisecond instant; strings go through the same strict parser as key
 * timestamps. `null` means the caller supplied an invalid clock.
 */
export function clockMicros(now: Date | string): number | null {
  if (now instanceof Date) {
    const millis = now.getTime();
    return Number.isFinite(millis) ? Math.trunc(millis) * 1000 : null;
  }
  return parseTimestampMicros(now);
}

/**
 * First clock-policy failure for a resolved key at `nowMicros`, or `null`.
 *
 * Precedence: a malformed `not_before`/`revoked_at` is `invalid_key_timestamp`;
 * then `revoked_at <= clock` is `key_revoked`; then `not_before > clock` is
 * `key_not_yet_valid`. Equality is a boundary: a key is valid exactly at its
 * `not_before` and already revoked exactly at its `revoked_at`. Status
 * (`revoked`) is checked by the caller before this helper and stays
 * authoritative: a future `revoked_at` never un-revokes it.
 */
export function keyClockError(entry: ReceiptKeyRecord, nowMicros: number): string | null {
  const notBefore =
    entry.notBefore === undefined || entry.notBefore === null
      ? null
      : parseTimestampMicros(entry.notBefore);
  const revokedAt =
    entry.revokedAt === undefined || entry.revokedAt === null
      ? null
      : parseTimestampMicros(entry.revokedAt);
  if (
    (entry.notBefore !== undefined && entry.notBefore !== null && notBefore === null) ||
    (entry.revokedAt !== undefined && entry.revokedAt !== null && revokedAt === null)
  ) {
    return INVALID_KEY_TIMESTAMP;
  }
  if (revokedAt !== null && nowMicros >= revokedAt) return KEY_REVOKED;
  if (notBefore !== null && nowMicros < notBefore) return KEY_NOT_YET_VALID;
  return null;
}

/**
 * Message prefixes -> stable machine-readable codes. The Rust
 * `TrustStoreError::code` uses the same strings, so one vector corpus can
 * assert that both engines reject a document for the same reason.
 */
const ERROR_CODES: readonly [string, string][] = [
  ["public_key must be base64 text", "public_key_not_text"],
  ["public_key is not valid base64", "public_key_not_base64"],
  ["Ed25519 public_key must decode to exactly 32 bytes", "public_key_wrong_length"],
  ["trusted key entry must be an object", "entry_not_an_object"],
  ["unknown trusted key fields", "unknown_key_fields"],
  ["missing trusted key field", "missing_key_field"],
  ["key_id must be a non-empty string", "invalid_key_id"],
  ["unsupported key algorithm", "unsupported_algorithm"],
  ["unsupported key status", "unsupported_status"],
  ["not_before must be a string or null", "optional_field_not_string"],
  ["revoked_at must be a string or null", "optional_field_not_string"],
  ["revocation_reason must be a string or null", "optional_field_not_string"],
  ["duplicate key_id", "duplicate_key_id"],
  ["duplicate public key material", "duplicate_public_key"],
  ["unknown key_id", "unknown_key_id"],
  ["cannot parse trust store", "invalid_json"],
  ["trust store must be an object", "not_an_object"],
  ["unknown trust store fields", "unknown_document_fields"],
  ["unsupported trust store schema", "unsupported_schema"],
  ["trust store keys must be a list", "keys_not_a_list"],
];

export class TrustStoreError extends Error {
  /** Stable code shared with the Rust `TrustStoreError::code`. */
  readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = "TrustStoreError";
    this.code =
      ERROR_CODES.find(([prefix]) => message.startsWith(prefix))?.[1] ?? "trust_store_error";
  }
}

export interface TrustedKeyDict {
  key_id: string;
  algorithm: string;
  public_key: string;
  status: KeyStatus;
  not_before?: string | null;
  revoked_at?: string | null;
  revocation_reason?: string | null;
}

const KEY_FIELDS = new Set([
  "key_id",
  "algorithm",
  "public_key",
  "status",
  "not_before",
  "revoked_at",
  "revocation_reason",
]);

interface StoredKey {
  keyId: string;
  rawPublicKey: Buffer;
  algorithm: string;
  status: KeyStatus;
  notBefore: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
}

function parseRawPublicKey(value: unknown): Buffer {
  if (typeof value !== "string") {
    throw new TrustStoreError("public_key must be base64 text");
  }
  const raw = decodeBase64Strict(value);
  if (raw === null) {
    throw new TrustStoreError("public_key is not valid base64");
  }
  if (raw.length !== 32) {
    throw new TrustStoreError("Ed25519 public_key must decode to exactly 32 bytes");
  }
  return raw;
}

function parseStoredKey(data: unknown): StoredKey {
  if (!isRecord(data)) {
    throw new TrustStoreError("trusted key entry must be an object");
  }
  const unknown = Object.keys(data).filter((key) => !KEY_FIELDS.has(key));
  if (unknown.length > 0) {
    throw new TrustStoreError(`unknown trusted key fields: ${unknown.join(", ")}`);
  }
  for (const required of ["key_id", "algorithm", "public_key", "status"]) {
    if (!(required in data)) {
      throw new TrustStoreError(`missing trusted key field: ${required}`);
    }
  }
  const keyId = data.key_id;
  if (typeof keyId !== "string" || keyId.trim().length === 0) {
    throw new TrustStoreError("key_id must be a non-empty string");
  }
  if (data.algorithm !== ALGORITHM_ED25519) {
    throw new TrustStoreError(`unsupported key algorithm: ${String(data.algorithm)}`);
  }
  if (data.status !== "active" && data.status !== "revoked") {
    throw new TrustStoreError(`unsupported key status: ${String(data.status)}`);
  }
  for (const optional of ["not_before", "revoked_at", "revocation_reason"]) {
    const value = data[optional];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new TrustStoreError(`${optional} must be a string or null`);
    }
  }
  return {
    keyId,
    rawPublicKey: parseRawPublicKey(data.public_key),
    algorithm: ALGORITHM_ED25519,
    status: data.status,
    notBefore: (data.not_before as string | null | undefined) ?? null,
    revokedAt: (data.revoked_at as string | null | undefined) ?? null,
    revocationReason: (data.revocation_reason as string | null | undefined) ?? null,
  };
}

function toRecord(stored: StoredKey): ReceiptKeyRecord {
  return {
    keyId: stored.keyId,
    publicKey: stored.rawPublicKey,
    algorithm: stored.algorithm,
    status: stored.status,
    revokedAt: stored.revokedAt,
    notBefore: stored.notBefore,
  };
}

/** Small reference trust store matching `dirgha.trust-store/v1`. */
export class TrustStore {
  private readonly keys = new Map<string, StoredKey>();

  constructor(entries: readonly unknown[] = []) {
    for (const entry of entries) this.insert(parseStoredKey(entry));
  }

  private insert(entry: StoredKey): void {
    if (this.keys.has(entry.keyId)) {
      throw new TrustStoreError(`duplicate key_id: ${entry.keyId}`);
    }
    for (const existing of this.keys.values()) {
      if (existing.rawPublicKey.equals(entry.rawPublicKey)) {
        throw new TrustStoreError(
          `duplicate public key material under ${existing.keyId} and ${entry.keyId}`,
        );
      }
    }
    this.keys.set(entry.keyId, entry);
  }

  static fromDict(data: unknown): TrustStore {
    if (!isRecord(data)) throw new TrustStoreError("trust store must be an object");
    const unknown = Object.keys(data).filter((key) => key !== "schema" && key !== "keys");
    if (unknown.length > 0) {
      throw new TrustStoreError(`unknown trust store fields: ${unknown.join(", ")}`);
    }
    if (data.schema !== TRUST_STORE_SCHEMA) {
      throw new TrustStoreError(`unsupported trust store schema: ${String(data.schema)}`);
    }
    if (!Array.isArray(data.keys)) {
      throw new TrustStoreError("trust store keys must be a list");
    }
    return new TrustStore(data.keys);
  }

  static fromJSON(text: string): TrustStore {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new TrustStoreError(
        `cannot parse trust store: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return TrustStore.fromDict(parsed);
  }

  lookup(keyId: string): ReceiptKeyRecord | null {
    const stored = this.keys.get(keyId);
    return stored ? toRecord(stored) : null;
  }

  findByPublicKey(rawPublicKey: Uint8Array): ReceiptKeyRecord | null {
    for (const stored of this.keys.values()) {
      if (stored.rawPublicKey.equals(Buffer.from(rawPublicKey))) return toRecord(stored);
    }
    return null;
  }

  list(): ReceiptKeyRecord[] {
    return [...this.keys.values()].map(toRecord);
  }

  activeKeys(): ReceiptKeyRecord[] {
    return this.list().filter((entry) => (entry.status ?? "active") === "active");
  }

  revokedKeys(): ReceiptKeyRecord[] {
    return this.list().filter((entry) => entry.status === "revoked");
  }

  addKey(keyId: string, publicKey: CryptoKeyInput, notBefore: string | null = null): ReceiptKeyRecord {
    const raw = publicKeyRawBytes(publicKey);
    const stored: StoredKey = {
      keyId,
      rawPublicKey: raw,
      algorithm: ALGORITHM_ED25519,
      status: "active",
      notBefore,
      revokedAt: null,
      revocationReason: null,
    };
    this.insert(stored);
    return toRecord(stored);
  }

  revoke(keyId: string, opts: { at?: string; reason?: string } = {}): ReceiptKeyRecord {
    const existing = this.keys.get(keyId);
    if (!existing) throw new TrustStoreError(`unknown key_id: ${keyId}`);
    const updated: StoredKey = {
      ...existing,
      status: "revoked",
      revokedAt: opts.at ?? new Date().toISOString(),
      revocationReason: opts.reason ?? null,
    };
    this.keys.set(keyId, updated);
    return toRecord(updated);
  }

  toDict(): { schema: typeof TRUST_STORE_SCHEMA; keys: TrustedKeyDict[] } {
    return {
      schema: TRUST_STORE_SCHEMA,
      keys: [...this.keys.values()].map((stored) => ({
        key_id: stored.keyId,
        algorithm: stored.algorithm,
        public_key: stored.rawPublicKey.toString("base64"),
        status: stored.status,
        ...(stored.notBefore !== null ? { not_before: stored.notBefore } : {}),
        ...(stored.revokedAt !== null ? { revoked_at: stored.revokedAt } : {}),
        ...(stored.revocationReason !== null
          ? { revocation_reason: stored.revocationReason }
          : {}),
      })),
    };
  }

  /** Resolver callback for receipt verification. */
  resolver(): ReceiptKeyResolver {
    return keyResolverFromLookup((keyId) => this.lookup(keyId), {
      findByPublicKey: (raw) => this.findByPublicKey(raw),
      list: () => this.list(),
    });
  }

  fingerprint(keyId: string): string | null {
    const stored = this.keys.get(keyId);
    return stored ? `key:sha256:${sha256Hex(stored.rawPublicKey)}` : null;
  }
}

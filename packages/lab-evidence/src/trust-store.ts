/**
 * Offline Ed25519 trust store with key rotation and revocation.
 *
 * A store lists named SPKI public keys with lifecycle state. `active` and
 * `retired` keys verify existing signatures; `retired` means "do not sign new
 * artifacts". `revoked` keys are always refused. Optional validity windows are
 * enforced against the caller-supplied verification time.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { KeyObject } from "node:crypto";
import { publicEd25519Key } from "./crypto.js";

export const TRUST_STORE_SCHEMA = "dirgha.lab.trust-store/1" as const;

export const TRUST_KEY_STATUSES = ["active", "retired", "revoked"] as const;
export type TrustKeyStatus = (typeof TRUST_KEY_STATUSES)[number];

export interface TrustStoreKey {
  readonly key_id: string;
  readonly public_key: string;
  readonly status?: TrustKeyStatus;
  readonly valid_from?: string;
  readonly valid_until?: string;
  readonly revoked_at?: string;
  readonly note?: string;
}

export interface LabTrustStore {
  readonly schema: typeof TRUST_STORE_SCHEMA;
  readonly keys: readonly TrustStoreKey[];
}

export interface TrustedKey {
  readonly key_id: string;
  readonly key: KeyObject;
  readonly status: TrustKeyStatus;
}

export interface TrustStoreResolution {
  readonly keys: readonly TrustedKey[];
  readonly errors: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

/** Validate trust store structure, key ids, statuses and Ed25519 public keys. */
export function validateTrustStore(raw: unknown): string[] {
  if (!isRecord(raw)) return ["trust store must be an object"];
  const errors: string[] = [];
  if (raw.schema !== TRUST_STORE_SCHEMA) errors.push(`schema must be ${TRUST_STORE_SCHEMA}`);
  if (!Array.isArray(raw.keys)) {
    errors.push("keys must be an array");
    return errors;
  }
  if (raw.keys.length === 0) errors.push("keys must contain at least one key");
  const ids = new Set<string>();
  raw.keys.forEach((entry, index) => {
    const path = `keys[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${path} must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.key_id)) errors.push(`${path}.key_id must be a non-empty string`);
    else if (ids.has(entry.key_id)) errors.push(`${path}.key_id must be unique`);
    else ids.add(entry.key_id);
    if (!isNonEmptyString(entry.public_key) || publicEd25519Key(entry.public_key) === null) {
      errors.push(`${path}.public_key must be an Ed25519 SPKI PEM public key`);
    }
    if (entry.status !== undefined && !(TRUST_KEY_STATUSES as readonly unknown[]).includes(entry.status)) {
      errors.push(`${path}.status must be active, retired or revoked`);
    }
    for (const field of ["valid_from", "valid_until", "revoked_at"] as const) {
      if (entry[field] !== undefined && !isTimestamp(entry[field])) {
        errors.push(`${path}.${field} must be an ISO timestamp`);
      }
    }
    if (entry.note !== undefined && !isNonEmptyString(entry.note)) {
      errors.push(`${path}.note must be a non-empty string`);
    }
  });
  return errors;
}

/**
 * Resolve usable Ed25519 keys for verification. When `keyId` is supplied the
 * named key must exist, be usable and be inside its validity window. Without
 * `keyId`, all non-revoked in-window keys are returned so a rotated store can
 * verify artifacts signed by either an active or retired key.
 */
export function resolveTrustedEd25519Keys(
  store: unknown,
  options: { readonly keyId?: string; readonly now?: Date | string } = {},
): TrustStoreResolution {
  const errors: string[] = [];
  const validation = validateTrustStore(store);
  if (validation.length > 0) return { keys: [], errors: validation.map((error) => `trust store: ${error}`) };
  const parsed = store as LabTrustStore;

  let nowMs: number;
  if (options.now === undefined) nowMs = Date.now();
  else if (options.now instanceof Date) nowMs = options.now.getTime();
  else nowMs = Date.parse(options.now);
  if (!Number.isFinite(nowMs)) return { keys: [], errors: ["verification time must be a valid timestamp"] };

  const candidates = options.keyId === undefined
    ? parsed.keys
    : parsed.keys.filter((entry) => entry.key_id === options.keyId);
  if (options.keyId !== undefined && candidates.length === 0) {
    return { keys: [], errors: [`trust store has no key with key_id ${JSON.stringify(options.keyId)}`] };
  }

  const keys: TrustedKey[] = [];
  for (const entry of candidates) {
    const status = entry.status ?? "active";
    const explicit = options.keyId !== undefined;
    if (status === "revoked") {
      if (explicit) errors.push(`trusted key ${JSON.stringify(entry.key_id)} is revoked`);
      continue;
    }
    if (entry.valid_from !== undefined && nowMs < Date.parse(entry.valid_from)) {
      if (explicit) errors.push(`trusted key ${JSON.stringify(entry.key_id)} is not valid yet`);
      continue;
    }
    if (entry.valid_until !== undefined && nowMs > Date.parse(entry.valid_until)) {
      if (explicit) errors.push(`trusted key ${JSON.stringify(entry.key_id)} has expired`);
      continue;
    }
    const key = publicEd25519Key(entry.public_key);
    if (key === null) continue;
    keys.push({ key_id: entry.key_id, key, status });
  }
  if (keys.length === 0 && errors.length === 0) {
    errors.push(options.keyId === undefined ? "trust store has no usable active or retired keys" : "trusted key is not usable");
  }
  return { keys, errors };
}

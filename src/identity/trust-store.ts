/**
 * Dirgha ID trust store: Ed25519 public keys addressed by `key_id`, with
 * active / retired / revoked status, validity windows, rotation chains and
 * revocation records.
 *
 * The base JSON shape is the shared `dirgha.trust-store/v1` contract: the
 * fields `schema`, `keys[]` (`key_id`, `algorithm`, `public_key`, `status`,
 * `not_before`, `revoked_at`, `revocation_reason`) round-trip byte-for-value
 * with the receipt trust store used by Dirgha Science. Extended fields
 * (`not_after`, `retired_at`, `rotated_to`, `rotated_from`, top-level
 * `rotations[]` / `revocations[]`) are additive and only emitted when used;
 * `toScienceCompatibleDict()` exports the strict v1 subset or fails closed.
 *
 * Node.js built-ins only. Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { encodeEd25519DidKey, type RawPublicKeyInput } from "./did-key.js";
import { deriveKeyId, normalizeIdentityPublicKey } from "./keys.js";

export const TRUST_STORE_SCHEMA = "dirgha.trust-store/v1";
export const ALGORITHM_ED25519 = "Ed25519";
export const KEY_STATUSES = ["active", "retired", "revoked"] as const;
export type TrustKeyStatus = (typeof KEY_STATUSES)[number];

const KEY_FIELDS = new Set([
  "key_id",
  "algorithm",
  "public_key",
  "status",
  "not_before",
  "not_after",
  "retired_at",
  "rotated_to",
  "rotated_from",
  "revoked_at",
  "revocation_reason",
]);
const REQUIRED_KEY_FIELDS = ["key_id", "algorithm", "public_key", "status"] as const;
const STORE_FIELDS = new Set(["schema", "keys", "rotations", "revocations"]);
const ROTATION_FIELDS = new Set(["from_key_id", "to_key_id", "at", "reason"]);
const REVOCATION_FIELDS = new Set(["key_id", "at", "reason"]);

export type TrustStoreErrorCode =
  | "invalid_store"
  | "unknown_field"
  | "unsupported_schema"
  | "unsupported_algorithm"
  | "unsupported_status"
  | "invalid_public_key"
  | "invalid_timestamp"
  | "duplicate_key_id"
  | "duplicate_public_key"
  | "unknown_key"
  | "key_not_active"
  | "key_already_revoked"
  | "incompatible_with_v1"
  | "store_not_found";

export class TrustStoreError extends Error {
  constructor(
    readonly code: TrustStoreErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "TrustStoreError";
  }
}

export interface TrustedKey {
  keyId: string;
  algorithm: typeof ALGORITHM_ED25519;
  publicKey: Buffer;
  publicKeyBase64: string;
  status: TrustKeyStatus;
  notBefore?: string;
  notAfter?: string;
  retiredAt?: string;
  rotatedTo?: string;
  rotatedFrom?: string;
  revokedAt?: string;
  revocationReason?: string;
}

export interface TrustedKeyEntry extends TrustedKey {
  toDict(): Record<string, unknown>;
}

export interface RotationRecord {
  fromKeyId: string;
  toKeyId: string;
  at: string;
  reason?: string;
}

export interface RevocationRecord {
  keyId: string;
  at: string;
  reason?: string;
}

export interface ResolveKeyResult {
  ok: boolean;
  reason?: string;
  key?: TrustedKey;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTimestamp(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TrustStoreError("invalid_timestamp", `${name} must be a string or null`);
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new TrustStoreError("invalid_timestamp", `${name} is not a parseable timestamp`);
  }
  return value;
}

function validateString(name: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TrustStoreError("invalid_store", `${name} must be a string or null`);
  }
  return value;
}

function decodePublicKeyBase64(value: unknown): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new TrustStoreError(
      "invalid_public_key",
      "public_key must be standard base64 of exactly 32 bytes",
    );
  }
  const raw = Buffer.from(value, "base64");
  if (raw.length !== 32) {
    throw new TrustStoreError(
      "invalid_public_key",
      `Ed25519 public_key must decode to exactly 32 bytes, got ${raw.length}`,
    );
  }
  return raw;
}

function makeKey(entry: {
  keyId: string;
  publicKey: Buffer;
  status: TrustKeyStatus;
  notBefore?: string;
  notAfter?: string;
  retiredAt?: string;
  rotatedTo?: string;
  rotatedFrom?: string;
  revokedAt?: string;
  revocationReason?: string;
}): TrustedKeyEntry {
  const key: TrustedKeyEntry = {
    keyId: entry.keyId,
    algorithm: ALGORITHM_ED25519,
    publicKey: Buffer.from(entry.publicKey),
    publicKeyBase64: entry.publicKey.toString("base64"),
    status: entry.status,
    ...(entry.notBefore !== undefined ? { notBefore: entry.notBefore } : {}),
    ...(entry.notAfter !== undefined ? { notAfter: entry.notAfter } : {}),
    ...(entry.retiredAt !== undefined ? { retiredAt: entry.retiredAt } : {}),
    ...(entry.rotatedTo !== undefined ? { rotatedTo: entry.rotatedTo } : {}),
    ...(entry.rotatedFrom !== undefined ? { rotatedFrom: entry.rotatedFrom } : {}),
    ...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
    ...(entry.revocationReason !== undefined
      ? { revocationReason: entry.revocationReason }
      : {}),
    toDict() {
      const out: Record<string, unknown> = {
        key_id: this.keyId,
        algorithm: this.algorithm,
        public_key: this.publicKeyBase64,
        status: this.status,
      };
      if (this.notBefore !== undefined) out.not_before = this.notBefore;
      if (this.notAfter !== undefined) out.not_after = this.notAfter;
      if (this.retiredAt !== undefined) out.retired_at = this.retiredAt;
      if (this.rotatedTo !== undefined) out.rotated_to = this.rotatedTo;
      if (this.rotatedFrom !== undefined) out.rotated_from = this.rotatedFrom;
      if (this.revokedAt !== undefined) out.revoked_at = this.revokedAt;
      if (this.revocationReason !== undefined) out.revocation_reason = this.revocationReason;
      return out;
    },
  };
  return key;
}

function parseKeyEntry(data: unknown): TrustedKeyEntry {
  if (!isRecord(data)) {
    throw new TrustStoreError("invalid_store", "trusted key entry must be an object");
  }
  for (const key of Object.keys(data)) {
    if (!KEY_FIELDS.has(key)) {
      throw new TrustStoreError("unknown_field", `unknown trusted key field: ${key}`);
    }
  }
  for (const required of REQUIRED_KEY_FIELDS) {
    if (!(required in data)) {
      throw new TrustStoreError("invalid_store", `missing trusted key field: ${required}`);
    }
  }
  const keyId = data.key_id;
  if (typeof keyId !== "string" || !keyId.trim()) {
    throw new TrustStoreError("invalid_store", "key_id must be a non-empty string");
  }
  if (data.algorithm !== ALGORITHM_ED25519) {
    throw new TrustStoreError(
      "unsupported_algorithm",
      `unsupported key algorithm: ${JSON.stringify(data.algorithm)}`,
    );
  }
  const status = data.status;
  if (typeof status !== "string" || !KEY_STATUSES.includes(status as TrustKeyStatus)) {
    throw new TrustStoreError(
      "unsupported_status",
      `unsupported key status: ${JSON.stringify(status)}`,
    );
  }
  const publicKey = decodePublicKeyBase64(data.public_key);
  return makeKey({
    keyId,
    publicKey,
    status: status as TrustKeyStatus,
    notBefore: validateTimestamp("not_before", data.not_before),
    notAfter: validateTimestamp("not_after", data.not_after),
    retiredAt: validateTimestamp("retired_at", data.retired_at),
    rotatedTo: validateString("rotated_to", data.rotated_to),
    rotatedFrom: validateString("rotated_from", data.rotated_from),
    revokedAt: validateTimestamp("revoked_at", data.revoked_at),
    revocationReason: validateString("revocation_reason", data.revocation_reason),
  });
}

function parseRotationRecord(data: unknown): RotationRecord {
  if (!isRecord(data)) {
    throw new TrustStoreError("invalid_store", "rotation record must be an object");
  }
  for (const key of Object.keys(data)) {
    if (!ROTATION_FIELDS.has(key)) {
      throw new TrustStoreError("unknown_field", `unknown rotation record field: ${key}`);
    }
  }
  const fromKeyId = validateString("from_key_id", data.from_key_id);
  const toKeyId = validateString("to_key_id", data.to_key_id);
  if (!fromKeyId || !toKeyId) {
    throw new TrustStoreError("invalid_store", "rotation record requires from_key_id and to_key_id");
  }
  const at = validateTimestamp("at", data.at);
  if (!at) {
    throw new TrustStoreError("invalid_store", "rotation record requires at");
  }
  const reason = validateString("reason", data.reason);
  return { fromKeyId, toKeyId, at, ...(reason !== undefined ? { reason } : {}) };
}

function parseRevocationRecord(data: unknown): RevocationRecord {
  if (!isRecord(data)) {
    throw new TrustStoreError("invalid_store", "revocation record must be an object");
  }
  for (const key of Object.keys(data)) {
    if (!REVOCATION_FIELDS.has(key)) {
      throw new TrustStoreError("unknown_field", `unknown revocation record field: ${key}`);
    }
  }
  const keyId = validateString("key_id", data.key_id);
  if (!keyId) {
    throw new TrustStoreError("invalid_store", "revocation record requires key_id");
  }
  const at = validateTimestamp("at", data.at);
  if (!at) {
    throw new TrustStoreError("invalid_store", "revocation record requires at");
  }
  const reason = validateString("reason", data.reason);
  return { keyId, at, ...(reason !== undefined ? { reason } : {}) };
}

function copyKey(key: TrustedKey): TrustedKey {
  const { toDict: _toDict, ...plain } = key as TrustedKeyEntry;
  return {
    ...plain,
    publicKey: Buffer.from(plain.publicKey),
  };
}

export class TrustStore {
  private readonly _keys = new Map<string, TrustedKeyEntry>();
  private readonly _rotations: RotationRecord[] = [];
  private readonly _revocations: RevocationRecord[] = [];

  constructor(keys: readonly TrustedKey[] = []) {
    for (const key of keys) {
      this._insert(key);
    }
  }

  private _insert(key: TrustedKey): TrustedKeyEntry {
    if (this._keys.has(key.keyId)) {
      throw new TrustStoreError("duplicate_key_id", `duplicate key_id: ${key.keyId}`);
    }
    for (const existing of this._keys.values()) {
      if (existing.publicKey.equals(key.publicKey)) {
        throw new TrustStoreError(
          "duplicate_public_key",
          `duplicate public key material under ${existing.keyId} and ${key.keyId}`,
        );
      }
    }
    const entry = makeKey({
      keyId: key.keyId,
      publicKey: key.publicKey,
      status: key.status,
      notBefore: key.notBefore,
      notAfter: key.notAfter,
      retiredAt: key.retiredAt,
      rotatedTo: key.rotatedTo,
      rotatedFrom: key.rotatedFrom,
      revokedAt: key.revokedAt,
      revocationReason: key.revocationReason,
    });
    this._keys.set(key.keyId, entry);
    return entry;
  }

  static fromDict(data: unknown): TrustStore {
    if (!isRecord(data)) {
      throw new TrustStoreError("invalid_store", "trust store must be an object");
    }
    for (const key of Object.keys(data)) {
      if (!STORE_FIELDS.has(key)) {
        throw new TrustStoreError("unknown_field", `unknown trust store field: ${key}`);
      }
    }
    if (data.schema !== TRUST_STORE_SCHEMA) {
      throw new TrustStoreError(
        "unsupported_schema",
        `unsupported trust store schema: ${JSON.stringify(data.schema)}`,
      );
    }
    if (!Array.isArray(data.keys)) {
      throw new TrustStoreError("invalid_store", "trust store keys must be a list");
    }
    const store = new TrustStore();
    for (const raw of data.keys) {
      const parsed = parseKeyEntry(raw);
      const inserted = store._insert(parsed);
      // Preserve extended fields parsed above (constructor path covers plain).
      store._keys.set(inserted.keyId, parsed);
    }
    if (data.rotations !== undefined) {
      if (!Array.isArray(data.rotations)) {
        throw new TrustStoreError("invalid_store", "rotations must be a list");
      }
      for (const raw of data.rotations) {
        store._rotations.push(parseRotationRecord(raw));
      }
    }
    if (data.revocations !== undefined) {
      if (!Array.isArray(data.revocations)) {
        throw new TrustStoreError("invalid_store", "revocations must be a list");
      }
      for (const raw of data.revocations) {
        store._revocations.push(parseRevocationRecord(raw));
      }
    }
    store._validateReferences();
    return store;
  }

  private _validateReferences(): void {
    for (const rotation of this._rotations) {
      if (!this._keys.has(rotation.fromKeyId)) {
        throw new TrustStoreError(
          "invalid_store",
          `rotation record references unknown from_key_id ${rotation.fromKeyId}`,
        );
      }
      if (!this._keys.has(rotation.toKeyId)) {
        throw new TrustStoreError(
          "invalid_store",
          `rotation record references unknown to_key_id ${rotation.toKeyId}`,
        );
      }
    }
    for (const revocation of this._revocations) {
      if (!this._keys.has(revocation.keyId)) {
        throw new TrustStoreError(
          "invalid_store",
          `revocation record references unknown key_id ${revocation.keyId}`,
        );
      }
    }
    for (const key of this._keys.values()) {
      if (key.rotatedTo !== undefined && !this._keys.has(key.rotatedTo)) {
        throw new TrustStoreError(
          "invalid_store",
          `key ${key.keyId} rotated_to unknown key ${key.rotatedTo}`,
        );
      }
      if (key.rotatedFrom !== undefined && !this._keys.has(key.rotatedFrom)) {
        throw new TrustStoreError(
          "invalid_store",
          `key ${key.keyId} rotated_from unknown key ${key.rotatedFrom}`,
        );
      }
    }
  }

  static async load(path: string): Promise<TrustStore> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new TrustStoreError("store_not_found", `trust store not found: ${path}`);
      }
      throw new TrustStoreError(
        "invalid_store",
        `cannot read trust store: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new TrustStoreError(
        "invalid_store",
        `cannot parse trust store JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return TrustStore.fromDict(data);
  }

  toDict(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      schema: TRUST_STORE_SCHEMA,
      keys: [...this._keys.values()].map((entry) => entry.toDict()),
    };
    if (this._rotations.length > 0) {
      out.rotations = this._rotations.map((record) => ({
        from_key_id: record.fromKeyId,
        to_key_id: record.toKeyId,
        at: record.at,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      }));
    }
    if (this._revocations.length > 0) {
      out.revocations = this._revocations.map((record) => ({
        key_id: record.keyId,
        at: record.at,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      }));
    }
    return out;
  }

  toJson(): string {
    return `${JSON.stringify(this.toDict(), null, 2)}\n`;
  }

  async save(path: string): Promise<void> {
    const dir = dirname(path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
    try {
      await writeFile(tmp, this.toJson(), { encoding: "utf8", mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  /**
   * Strict `dirgha.trust-store/v1` export for readers that do not know the
   * extended fields (e.g. the receipt verifier). Fails closed rather than
   * silently dropping rotation/retirement state; audit record arrays may be
   * dropped only when the caller explicitly opts in, while key status and
   * revocation fields remain intact.
   */
  toScienceCompatibleDict(
    options: { allowDroppingAuditRecords?: boolean } = {},
  ): Record<string, unknown> {
    for (const key of this._keys.values()) {
      if (
        key.status === "retired" ||
        key.notAfter !== undefined ||
        key.retiredAt !== undefined ||
        key.rotatedTo !== undefined ||
        key.rotatedFrom !== undefined
      ) {
        throw new TrustStoreError(
          "incompatible_with_v1",
          `key ${key.keyId} uses extended fields not representable in dirgha.trust-store/v1`,
        );
      }
    }
    if (
      !options.allowDroppingAuditRecords &&
      (this._rotations.length > 0 || this._revocations.length > 0)
    ) {
      throw new TrustStoreError(
        "incompatible_with_v1",
        "trust store has rotation/revocation records; pass allowDroppingAuditRecords to export the v1 key subset",
      );
    }
    return {
      schema: TRUST_STORE_SCHEMA,
      keys: [...this._keys.values()].map((entry) => entry.toDict()),
    };
  }

  addKey(
    keyId: string,
    publicKey: RawPublicKeyInput,
    options: {
      notBefore?: string;
      notAfter?: string;
      createdAt?: string;
    } = {},
  ): TrustedKey {
    if (typeof keyId !== "string" || !keyId.trim()) {
      throw new TrustStoreError("invalid_store", "key_id must be a non-empty string");
    }
    const raw = normalizeIdentityPublicKey(publicKey);
    const inserted = this._insert({
      keyId: keyId.trim(),
      algorithm: ALGORITHM_ED25519,
      publicKey: raw,
      publicKeyBase64: raw.toString("base64"),
      status: "active",
      notBefore: validateTimestamp("not_before", options.notBefore ?? options.createdAt),
      notAfter: validateTimestamp("not_after", options.notAfter),
    });
    return copyKey(inserted);
  }

  lookup(keyId: string): TrustedKey | undefined {
    const key = this._keys.get(keyId);
    return key ? copyKey(key) : undefined;
  }

  findByPublicKey(publicKey: RawPublicKeyInput): TrustedKey | undefined {
    const raw = normalizeIdentityPublicKey(publicKey);
    for (const entry of this._keys.values()) {
      if (entry.publicKey.equals(raw)) return copyKey(entry);
    }
    return undefined;
  }

  findByDid(did: string): TrustedKey | undefined {
    for (const entry of this._keys.values()) {
      if (encodeEd25519DidKey(entry.publicKey) === did) return copyKey(entry);
    }
    return undefined;
  }

  keys(): TrustedKey[] {
    return [...this._keys.values()].map(copyKey);
  }

  activeKeys(): TrustedKey[] {
    return this.keys().filter((key) => key.status === "active");
  }

  retiredKeys(): TrustedKey[] {
    return this.keys().filter((key) => key.status === "retired");
  }

  revokedKeys(): TrustedKey[] {
    return this.keys().filter((key) => key.status === "revoked");
  }

  /** Most recently added active key (rotation appends the successor). */
  currentKey(): TrustedKey | undefined {
    const active = [...this._keys.values()].filter((key) => key.status === "active");
    const last = active[active.length - 1];
    return last ? copyKey(last) : undefined;
  }

  rotations(): RotationRecord[] {
    return this._rotations.map((record) => ({ ...record }));
  }

  revocations(): RevocationRecord[] {
    return this._revocations.map((record) => ({ ...record }));
  }

  has(keyId: string): boolean {
    return this._keys.has(keyId);
  }

  get size(): number {
    return this._keys.size;
  }

  /**
   * Resolve a key for offline signature/document verification. Revoked and
   * retired keys fail closed by default; historical verification may opt into
   * retired keys with `allowRetired: true`, which still enforces the validity
   * window (rotation closes the old key's window at `not_after`).
   */
  resolveForVerification(
    keyId: string,
    options: { at?: string; allowRetired?: boolean } = {},
  ): ResolveKeyResult {
    const key = this._keys.get(keyId);
    if (!key) return { ok: false, reason: "unknown_key" };
    const plain = copyKey(key);
    if (key.status === "revoked") return { ok: false, reason: "key_revoked", key: plain };
    if (key.status === "retired" && !options.allowRetired) {
      return { ok: false, reason: "key_retired", key: plain };
    }
    const at = options.at ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(at))) {
      return { ok: false, reason: "invalid_time", key: plain };
    }
    const atMs = Date.parse(at);
    if (key.notBefore !== undefined && atMs < Date.parse(key.notBefore)) {
      return { ok: false, reason: "key_not_yet_valid", key: plain };
    }
    if (key.notAfter !== undefined && atMs > Date.parse(key.notAfter)) {
      return { ok: false, reason: "key_expired", key: plain };
    }
    return { ok: true, key: plain };
  }

  rotate(
    fromKeyId: string,
    newPublicKey: RawPublicKeyInput,
    options: {
      newKeyId?: string;
      at?: string;
      reason?: string;
      notBefore?: string;
      notAfter?: string;
    } = {},
  ): { previous: TrustedKey; next: TrustedKey; record: RotationRecord } {
    const existing = this._keys.get(fromKeyId);
    if (!existing) {
      throw new TrustStoreError("unknown_key", `unknown key_id: ${fromKeyId}`);
    }
    if (existing.status !== "active") {
      throw new TrustStoreError(
        "key_not_active",
        `key ${fromKeyId} is ${existing.status} and cannot be rotated`,
      );
    }
    const raw = normalizeIdentityPublicKey(newPublicKey);
    const newKeyId = options.newKeyId?.trim() || deriveKeyId(raw);
    if (newKeyId === fromKeyId) {
      throw new TrustStoreError("duplicate_key_id", "rotation must produce a new key_id");
    }
    const at = validateTimestamp("at", options.at ?? new Date().toISOString())!;
    const notBefore = validateTimestamp("not_before", options.notBefore ?? at);
    const notAfter = validateTimestamp("not_after", options.notAfter);
    const reason = validateString("reason", options.reason);
    if (notAfter !== undefined && Date.parse(notAfter) < Date.parse(at)) {
      throw new TrustStoreError("invalid_timestamp", "not_after precedes rotation time");
    }

    // Validate the successor before mutating the store.
    if (this._keys.has(newKeyId)) {
      throw new TrustStoreError("duplicate_key_id", `duplicate key_id: ${newKeyId}`);
    }
    for (const candidate of this._keys.values()) {
      if (candidate.publicKey.equals(raw)) {
        throw new TrustStoreError(
          "duplicate_public_key",
          `public key already registered as ${candidate.keyId}`,
        );
      }
    }

    const previousNotAfter =
      existing.notAfter !== undefined && Date.parse(existing.notAfter) < Date.parse(at)
        ? existing.notAfter
        : at;
    const previous = makeKey({
      keyId: existing.keyId,
      publicKey: existing.publicKey,
      status: "retired",
      notBefore: existing.notBefore,
      notAfter: previousNotAfter,
      retiredAt: at,
      rotatedTo: newKeyId,
      rotatedFrom: existing.rotatedFrom,
      revokedAt: existing.revokedAt,
      revocationReason: existing.revocationReason,
    });
    const next = makeKey({
      keyId: newKeyId,
      publicKey: raw,
      status: "active",
      notBefore,
      notAfter,
      rotatedFrom: fromKeyId,
    });
    this._keys.set(fromKeyId, previous);
    this._keys.set(newKeyId, next);
    const record: RotationRecord = {
      fromKeyId,
      toKeyId: newKeyId,
      at,
      ...(reason !== undefined ? { reason } : {}),
    };
    this._rotations.push(record);
    return {
      previous: copyKey(previous),
      next: copyKey(next),
      record: { ...record },
    };
  }

  revoke(
    keyId: string,
    options: { at?: string; reason?: string } = {},
  ): { key: TrustedKey; record: RevocationRecord } {
    const existing = this._keys.get(keyId);
    if (!existing) {
      throw new TrustStoreError("unknown_key", `unknown key_id: ${keyId}`);
    }
    if (existing.status === "revoked") {
      throw new TrustStoreError("key_already_revoked", `key ${keyId} is already revoked`);
    }
    const at = validateTimestamp("at", options.at ?? new Date().toISOString())!;
    const reason = validateString("reason", options.reason);
    const revoked = makeKey({
      keyId: existing.keyId,
      publicKey: existing.publicKey,
      status: "revoked",
      notBefore: existing.notBefore,
      notAfter: existing.notAfter,
      retiredAt: existing.retiredAt,
      rotatedTo: existing.rotatedTo,
      rotatedFrom: existing.rotatedFrom,
      revokedAt: at,
      revocationReason: reason,
    });
    this._keys.set(keyId, revoked);
    const record: RevocationRecord = {
      keyId,
      at,
      ...(reason !== undefined ? { reason } : {}),
    };
    this._revocations.push(record);
    return { key: copyKey(revoked), record: { ...record } };
  }
}

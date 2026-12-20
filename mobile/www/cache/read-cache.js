/**
 * Offline read cache for the last successful runs and approvals lists.
 *
 * Persistence goes through an injected KeyValueStorage. Each resource stores
 * one JSON envelope with a schema version and a saved-at timestamp, so a
 * schema bump, corrupt payload or expired entry invalidates the cache instead
 * of showing stale or unreadable data. Only allowlisted summary fields are
 * kept; tokens, headers, cookies and unknown fields never reach storage.
 */

/** Bump when the stored envelope or allowlisted field shape changes. */
export const READ_CACHE_SCHEMA_VERSION = 1;
export const READ_CACHE_KEY_PREFIX = "dirgha.mobile.readcache.";
export const READ_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const READ_CACHE_MAX_ITEMS = 50;
export const READ_CACHE_MAX_BYTES = 32 * 1024;
export const READ_CACHE_RESOURCES = /** @type {const} */ (["runs", "approvals"]);

/** @typedef {"runs" | "approvals"} ReadCacheResource */
/** @typedef {"hit" | "miss" | "expired" | "version-mismatch" | "corrupt"} ReadCacheReadKind */
/** @typedef {{ schemaVersion: number, savedAt: number, items: Array<Record<string, string>> }} ReadCacheEnvelope */

const RUN_FIELDS = ["id", "title", "status", "updatedAt", "branch"];
const APPROVAL_FIELDS = ["id", "action", "target", "status", "requestedAt", "expiresAt", "runId"];
const MAX_FIELD_LENGTH = 200;
const SECRET_KEY_PATTERN = /(token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|session|private[-_]?key)/i;

/**
 * @param {unknown} value
 * @returns {value is ReadCacheResource}
 */
export function isReadCacheResource(value) {
  return value === "runs" || value === "approvals";
}

/**
 * @param {ReadCacheResource} resource
 * @param {unknown} item
 * @returns {Record<string, string> | null}
 */
function sanitizeItem(resource, item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const source = /** @type {Record<string, unknown>} */ (item);
  const id = source.id;
  if (typeof id !== "string" || id.length === 0) return null;
  const fields = resource === "runs" ? RUN_FIELDS : APPROVAL_FIELDS;
  /** @type {Record<string, string>} */
  const clean = {};
  for (const field of fields) {
    if (SECRET_KEY_PATTERN.test(field)) continue;
    const value = source[field];
    if (typeof value !== "string") continue;
    clean[field] = value.length > MAX_FIELD_LENGTH ? value.slice(0, MAX_FIELD_LENGTH) : value;
  }
  return clean;
}

/**
 * Allowlist-sanitize a resource list. Exported so callers can render live
 * responses through the same field policy the cache stores.
 * @param {ReadCacheResource} resource
 * @param {unknown} items
 * @returns {Array<Record<string, string>>}
 */
export function sanitizeItems(resource, items) {
  if (!isReadCacheResource(resource)) throw new TypeError(`Unknown read cache resource: ${String(resource)}`);
  if (!Array.isArray(items)) return [];
  /** @type {Array<Record<string, string>>} */
  const clean = [];
  for (const item of items) {
    const sanitized = sanitizeItem(resource, item);
    if (sanitized) clean.push(sanitized);
  }
  return clean;
}

/** @param {string} value */
function byteLength(value) {
  return new TextEncoder().encode(value).length;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class ReadCache {
  /**
   * @param {{ storage: import("./storage.js").KeyValueStorage, schemaVersion?: number, ttlMs?: number, maxItems?: number, maxBytes?: number }} options
   */
  constructor(options) {
    if (!options || !options.storage) throw new TypeError("ReadCache requires a storage adapter");
    this.storage = options.storage;
    this.schemaVersion = options.schemaVersion ?? READ_CACHE_SCHEMA_VERSION;
    this.ttlMs = options.ttlMs ?? READ_CACHE_TTL_MS;
    this.maxItems = options.maxItems ?? READ_CACHE_MAX_ITEMS;
    this.maxBytes = options.maxBytes ?? READ_CACHE_MAX_BYTES;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) throw new RangeError("ttlMs must be positive");
    if (!Number.isInteger(this.maxItems) || this.maxItems < 0) throw new RangeError("maxItems must be a non-negative integer");
    if (!Number.isFinite(this.maxBytes) || this.maxBytes <= 0) throw new RangeError("maxBytes must be positive");
  }

  /** @param {ReadCacheResource} resource */
  keyFor(resource) {
    if (!isReadCacheResource(resource)) throw new TypeError(`Unknown read cache resource: ${String(resource)}`);
    return `${READ_CACHE_KEY_PREFIX}${resource}`;
  }

  /**
   * Cache a successful read. Returns `saved: false` when no item fits inside
   * the byte budget; in that case nothing is written rather than storing an
   * empty list that would read as "no data".
   * @param {ReadCacheResource} resource
   * @param {unknown} items
   * @param {number} now
   * @returns {Promise<{ saved: boolean, savedAt: number, count: number, bytes: number, reason?: "size" }>}
   */
  async write(resource, items, now) {
    if (!isReadCacheResource(resource)) throw new TypeError(`Unknown read cache resource: ${String(resource)}`);
    if (!Number.isFinite(now)) throw new RangeError("now must be a finite timestamp");
    const sanitized = sanitizeItems(resource, items).slice(0, this.maxItems);
    const hadItems = sanitized.length > 0;
    /** @type {Array<Record<string, string>>} */
    let bounded = sanitized.slice();
    /** @type {ReadCacheEnvelope} */
    let envelope = { schemaVersion: this.schemaVersion, savedAt: now, items: bounded };
    let serialized = JSON.stringify(envelope);
    while (bounded.length > 0 && byteLength(serialized) > this.maxBytes) {
      bounded = bounded.slice(0, -1);
      envelope = { schemaVersion: this.schemaVersion, savedAt: now, items: bounded };
      serialized = JSON.stringify(envelope);
    }
    if (hadItems && bounded.length === 0) {
      return { saved: false, savedAt: now, count: 0, bytes: 0, reason: "size" };
    }
    if (byteLength(serialized) > this.maxBytes) {
      return { saved: false, savedAt: now, count: 0, bytes: 0, reason: "size" };
    }
    await this.storage.setItem(this.keyFor(resource), serialized);
    return { saved: true, savedAt: now, count: bounded.length, bytes: byteLength(serialized) };
  }

  /**
   * Read a cached list. Invalid envelopes are removed and reported with an
   * explicit reason so the UI can explain why no saved data is shown.
   * @param {ReadCacheResource} resource
   * @param {number} now
   * @returns {Promise<{ kind: "hit", savedAt: number, items: Array<Record<string, string>> } | { kind: "miss" } | { kind: "expired", savedAt?: number } | { kind: "version-mismatch", storedVersion?: number } | { kind: "corrupt" }>}
   */
  async read(resource, now) {
    if (!isReadCacheResource(resource)) throw new TypeError(`Unknown read cache resource: ${String(resource)}`);
    if (!Number.isFinite(now)) throw new RangeError("now must be a finite timestamp");
    const key = this.keyFor(resource);
    const raw = await this.storage.getItem(key);
    if (raw === null || raw === undefined) return { kind: "miss" };

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await this.storage.removeItem(key);
      return { kind: "corrupt" };
    }
    if (!isRecord(parsed)) {
      await this.storage.removeItem(key);
      return { kind: "corrupt" };
    }
    if (typeof parsed.schemaVersion !== "number") {
      await this.storage.removeItem(key);
      return { kind: "corrupt" };
    }
    if (parsed.schemaVersion !== this.schemaVersion) {
      await this.storage.removeItem(key);
      return { kind: "version-mismatch", storedVersion: parsed.schemaVersion };
    }
    if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt) || parsed.savedAt <= 0) {
      await this.storage.removeItem(key);
      return { kind: "corrupt" };
    }
    if (!Array.isArray(parsed.items)) {
      await this.storage.removeItem(key);
      return { kind: "corrupt" };
    }
    if (now - parsed.savedAt > this.ttlMs) {
      await this.storage.removeItem(key);
      return { kind: "expired", savedAt: parsed.savedAt };
    }

    // Re-sanitize on read: a payload written by an older or tampered process
    // must not bypass the allowlist just because its schema version matched.
    const items = sanitizeItems(resource, parsed.items).slice(0, this.maxItems);
    return { kind: "hit", savedAt: parsed.savedAt, items };
  }

  /** @param {ReadCacheResource} [resource] */
  async clear(resource) {
    if (resource !== undefined) {
      await this.storage.removeItem(this.keyFor(resource));
      return;
    }
    for (const name of READ_CACHE_RESOURCES) {
      await this.storage.removeItem(this.keyFor(name));
    }
  }
}

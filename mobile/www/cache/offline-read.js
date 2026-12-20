/**
 * Read-through loader: try the network, fall back to the last saved list.
 *
 * The transport, clock and online check are injected. A failed or malformed
 * response never clears a good cache entry; a successful response replaces
 * it. When the network fails and no usable cache entry exists, the result is
 * an explicit `unavailable` state with the cache reason, never silent success.
 */

import { READ_CACHE_RESOURCES, sanitizeItems } from "./read-cache.js";

/** @typedef {import("./read-cache.js").ReadCache} ReadCache */
/** @typedef {import("./read-cache.js").ReadCacheResource} ReadCacheResource */
/** @typedef {"live" | "offline" | "unavailable"} OfflineReadStatus */
/** @typedef {{ status: "live", items: Array<Record<string, string>>, savedAt: number } | { status: "offline", items: Array<Record<string, string>>, savedAt: number } | { status: "unavailable", items: [], reason: "miss" | "expired" | "version-mismatch" | "corrupt" | "size" | "invalid-response" }} OfflineReadResult */

/** @typedef {{ cache: ReadCache, transports: Partial<Record<ReadCacheResource, () => Promise<unknown>>> & { runs?: () => Promise<unknown>, approvals?: () => Promise<unknown> } , now?: () => number, isOnline?: () => boolean }} OfflineReadOptions */

export class OfflineReadRepository {
  /**
   * @param {OfflineReadOptions} options
   */
  constructor(options) {
    if (!options || !options.cache) throw new TypeError("OfflineReadRepository requires a cache");
    if (!options.transports) throw new TypeError("OfflineReadRepository requires transports");
    this.cache = options.cache;
    this.transports = options.transports;
    this.now = options.now ?? (() => Date.now());
    this.isOnline = options.isOnline ?? (() => true);
  }

  /**
   * @param {ReadCacheResource} resource
   * @returns {Promise<OfflineReadResult>}
   */
  async load(resource) {
    if (!READ_CACHE_RESOURCES.includes(resource)) {
      throw new TypeError(`Unknown read cache resource: ${String(resource)}`);
    }
    const now = this.now();
    const transport = this.transports[resource];
    if (this.isOnline() && typeof transport === "function") {
      try {
        const payload = await transport();
        if (!Array.isArray(payload)) {
          return this.fallback(resource, now, "invalid-response");
        }
        const items = sanitizeItems(resource, payload);
        const write = await this.cache.write(resource, items, now);
        return {
          status: "live",
          items,
          savedAt: write.saved ? write.savedAt : now,
        };
      } catch {
        // Network failure or rejected transport: fall through to saved data.
      }
    }
    return this.fallback(resource, now);
  }

  /**
   * @param {ReadCacheResource} resource
   * @param {number} now
   * @param {"invalid-response"} [overrideReason]
   * @returns {Promise<OfflineReadResult>}
   */
  async fallback(resource, now, overrideReason) {
    const cached = await this.cache.read(resource, now);
    if (cached.kind === "hit") {
      return { status: "offline", items: cached.items, savedAt: cached.savedAt };
    }
    const reason = overrideReason ?? cached.kind;
    return { status: "unavailable", items: [], reason };
  }

  /**
   * @param {readonly ReadCacheResource[]} [resources]
   * @returns {Promise<Record<ReadCacheResource, OfflineReadResult>>}
   */
  async loadAll(resources = READ_CACHE_RESOURCES) {
    /** @type {Record<string, OfflineReadResult>} */
    const results = {};
    for (const resource of resources) {
      results[resource] = await this.load(resource);
    }
    return /** @type {Record<ReadCacheResource, OfflineReadResult>} */ (results);
  }
}

/**
 * Small async key/value storage abstraction for the mobile read cache.
 *
 * The cache never talks to a platform API directly. The app injects a
 * Capacitor Preferences adapter when the plugin bridge is present, otherwise
 * a localStorage adapter, otherwise an in-memory fallback. Tests inject
 * `MemoryStorage` so no wall-clock, browser or native state leaks in.
 */

/**
 * @typedef {Object} KeyValueStorage
 * @property {(key: string) => Promise<string | null>} getItem
 * @property {(key: string, value: string) => Promise<void>} setItem
 * @property {(key: string) => Promise<void>} removeItem
 */

/** In-memory fake used by tests and platforms with no persistent storage. */
export class MemoryStorage {
  constructor() {
    /** @type {Map<string, string>} */
    this.values = new Map();
  }

  /** @param {string} key @returns {Promise<string | null>} */
  async getItem(key) {
    return this.values.has(key) ? this.values.get(key) ?? null : null;
  }

  /** @param {string} key @param {string} value @returns {Promise<void>} */
  async setItem(key, value) {
    this.values.set(key, String(value));
  }

  /** @param {string} key @returns {Promise<void>} */
  async removeItem(key) {
    this.values.delete(key);
  }
}

/**
 * Wrap a Web Storage-like object (localStorage/sessionStorage).
 * @param {{ getItem(key: string): string | null, setItem(key: string, value: string): void, removeItem(key: string): void }} storage
 * @returns {KeyValueStorage}
 */
export function createLocalStorageAdapter(storage) {
  return {
    async getItem(key) {
      return storage.getItem(key);
    },
    async setItem(key, value) {
      storage.setItem(key, String(value));
    },
    async removeItem(key) {
      storage.removeItem(key);
    },
  };
}

/**
 * Wrap a Capacitor Preferences-compatible plugin ({ get, set, remove }).
 * The plugin is injected rather than imported so no runtime dependency is
 * added to the shell.
 * @param {{ get(input: { key: string }): Promise<{ value?: string | null } | null | undefined>, set(input: { key: string, value: string }): Promise<unknown>, remove(input: { key: string }): Promise<unknown> }} preferences
 * @returns {KeyValueStorage}
 */
export function createPreferencesAdapter(preferences) {
  return {
    async getItem(key) {
      const result = await preferences.get({ key });
      return result && typeof result.value === "string" ? result.value : null;
    },
    async setItem(key, value) {
      await preferences.set({ key, value: String(value) });
    },
    async removeItem(key) {
      await preferences.remove({ key });
    },
  };
}

/**
 * Pick the best available adapter, preferring native Preferences, then
 * localStorage, then memory. A storage that throws (private mode, quota,
 * disabled WebView storage) is treated as unavailable rather than crashing
 * the shell.
 * @param {{ preferences?: unknown, localStorage?: unknown }} [sources]
 * @returns {KeyValueStorage}
 */
export function createAppStorage(sources = {}) {
  const preferences = sources.preferences ?? getCapacitorPreferences();
  if (isPreferencesLike(preferences)) {
    return createPreferencesAdapter(/** @type {any} */ (preferences));
  }

  const local = sources.localStorage ?? getSafeLocalStorage();
  if (isWebStorageLike(local)) {
    return createLocalStorageAdapter(/** @type {any} */ (local));
  }

  return new MemoryStorage();
}

function getCapacitorPreferences() {
  const capacitor = /** @type {any} */ (globalThis).Capacitor;
  return capacitor && capacitor.Plugins ? capacitor.Plugins.Preferences : undefined;
}

function getSafeLocalStorage() {
  try {
    return /** @type {any} */ (globalThis).localStorage;
  } catch {
    return undefined;
  }
}

/** @param {unknown} value */
function isPreferencesLike(value) {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (/** @type {any} */ (value).get) === "function" &&
    typeof (/** @type {any} */ (value).set) === "function" &&
    typeof (/** @type {any} */ (value).remove) === "function"
  );
}

/** @param {unknown} value */
function isWebStorageLike(value) {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (/** @type {any} */ (value).getItem) === "function" &&
    typeof (/** @type {any} */ (value).setItem) === "function" &&
    typeof (/** @type {any} */ (value).removeItem) === "function"
  );
}

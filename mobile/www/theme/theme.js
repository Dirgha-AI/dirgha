/**
 * Theme preference handling for the mobile shell.
 *
 * The CSS owns the palette (warm-mono tokens, `prefers-color-scheme` and
 * `[data-theme="light"|"dark"]` overrides). This module only stores the
 * preference, validates it fail-closed to "system", and writes `data-theme`
 * on the root element so an explicit choice wins over the OS setting.
 */

export const THEME_PREFERENCES = /** @type {const} */ (["system", "light", "dark"]);
export const THEME_STORAGE_KEY = "dirgha.mobile.theme";
export const DEFAULT_THEME_PREFERENCE = "system";

/** @typedef {"system" | "light" | "dark"} ThemePreference */
/** @typedef {"light" | "dark"} ResolvedTheme */

/** @param {unknown} value @returns {value is ThemePreference} */
export function isThemePreference(value) {
  return value === "system" || value === "light" || value === "dark";
}

/**
 * @param {unknown} value
 * @returns {ThemePreference}
 */
export function normalizeThemePreference(value) {
  return isThemePreference(value) ? value : DEFAULT_THEME_PREFERENCE;
}

/**
 * Resolve the visible palette for a preference and OS dark-mode flag.
 * @param {unknown} preference
 * @param {boolean} prefersDark
 * @returns {ResolvedTheme}
 */
export function resolveTheme(preference, prefersDark) {
  const safe = normalizeThemePreference(preference);
  if (safe === "light") return "light";
  if (safe === "dark") return "dark";
  return prefersDark ? "dark" : "light";
}

/**
 * @param {unknown} preference
 * @returns {ThemePreference}
 */
export function nextTheme(preference) {
  const current = normalizeThemePreference(preference);
  const index = THEME_PREFERENCES.indexOf(current);
  return THEME_PREFERENCES[(index + 1) % THEME_PREFERENCES.length];
}

/**
 * @param {{ setAttribute(name: string, value: string): void }} root
 * @param {unknown} preference
 * @returns {ThemePreference}
 */
export function applyTheme(root, preference) {
  const safe = normalizeThemePreference(preference);
  root.setAttribute("data-theme", safe);
  return safe;
}

export class ThemeController {
  /**
   * @param {{ storage: import("../cache/storage.js").KeyValueStorage, root: { setAttribute(name: string, value: string): void }, storageKey?: string }} options
   */
  constructor(options) {
    if (!options || !options.storage) throw new TypeError("ThemeController requires a storage adapter");
    if (!options.root) throw new TypeError("ThemeController requires a root element");
    this.storage = options.storage;
    this.root = options.root;
    this.storageKey = options.storageKey ?? THEME_STORAGE_KEY;
    /** @type {ThemePreference} */
    this.preference = DEFAULT_THEME_PREFERENCE;
  }

  /** Load the stored preference (invalid/missing -> system) and apply it. */
  async load() {
    let stored = null;
    try {
      stored = await this.storage.getItem(this.storageKey);
    } catch {
      stored = null;
    }
    this.preference = applyTheme(this.root, stored);
    return this.preference;
  }

  /**
   * Persist and apply a preference. Storage failure still applies the theme
   * for this session and reports `persisted: false` rather than throwing.
   * @param {unknown} preference
   * @returns {Promise<{ preference: ThemePreference, persisted: boolean }>}
   */
  async set(preference) {
    const safe = applyTheme(this.root, preference);
    this.preference = safe;
    try {
      await this.storage.setItem(this.storageKey, safe);
      return { preference: safe, persisted: true };
    } catch {
      return { preference: safe, persisted: false };
    }
  }

  /** Advance system -> light -> dark -> system. */
  async toggle() {
    return this.set(nextTheme(this.preference));
  }
}

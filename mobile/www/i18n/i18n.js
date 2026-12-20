/**
 * Tiny translation + locale-formatting helper for the mobile shell.
 *
 * No runtime dependency: `t()` interpolates `{name}` placeholders, falls back
 * to the source locale when a key is missing, and reports missing keys to an
 * injectable warning sink. Dates and numbers go through Intl with the active
 * locale.
 */

import { CATALOGS, DEFAULT_LOCALE } from "./catalog.js";

/** @typedef {import("./catalog.js").MessageCatalog} MessageCatalog */
/** @typedef {{ locale: string, key: string, fallbackUsed: boolean }} MissingKeyInfo */

/**
 * @param {unknown} locale
 * @returns {string}
 */
export function normalizeLocale(locale) {
  if (typeof locale !== "string") return DEFAULT_LOCALE;
  const base = locale.trim().toLowerCase().split(/[-_]/)[0];
  return Object.prototype.hasOwnProperty.call(CATALOGS, base) ? base : DEFAULT_LOCALE;
}

/**
 * @param {string} template
 * @param {Record<string, unknown>} params
 */
function interpolate(template, params) {
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (_match, name) => {
    const value = params[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

/**
 * @param {string | number | Date} value
 * @returns {Date | null}
 */
function toValidDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export class I18n {
  /**
   * @param {{ locale?: string, catalogs?: Record<string, MessageCatalog>, fallbackLocale?: string, onMissingKey?: (info: MissingKeyInfo) => void }} [options]
   */
  constructor(options = {}) {
    this.catalogs = options.catalogs ?? CATALOGS;
    this.fallbackLocale = options.fallbackLocale ?? DEFAULT_LOCALE;
    this.locale = normalizeLocale(options.locale ?? DEFAULT_LOCALE);
    this.onMissingKey =
      options.onMissingKey ??
      ((info) => {
        console.warn(`[i18n] missing key "${info.key}" for locale "${info.locale}"`);
      });
    /** @type {Set<string>} */
    this.warned = new Set();
  }

  /** @param {string} locale */
  setLocale(locale) {
    this.locale = normalizeLocale(locale);
    return this.locale;
  }

  /**
   * @param {string} key
   * @param {string} [locale]
   */
  has(key, locale = this.locale) {
    const catalog = this.catalogs[normalizeLocale(locale)] ?? {};
    const fallback = this.catalogs[this.fallbackLocale] ?? {};
    return typeof catalog[key] === "string" || typeof fallback[key] === "string";
  }

  /**
   * @param {string} key
   * @param {Record<string, unknown>} [params]
   * @returns {string}
   */
  t(key, params = {}) {
    const catalog = this.catalogs[this.locale] ?? {};
    const fallback = this.catalogs[this.fallbackLocale] ?? {};
    const localValue = catalog[key];
    const fallbackValue = fallback[key];
    const resolved = typeof localValue === "string" ? localValue : typeof fallbackValue === "string" ? fallbackValue : undefined;
    if (resolved === undefined) {
      this.reportMissing(key, false);
      return key;
    }
    if (typeof localValue !== "string") {
      this.reportMissing(key, true);
    }
    return interpolate(resolved, params);
  }

  /**
   * @param {string} key
   * @param {boolean} fallbackUsed
   */
  reportMissing(key, fallbackUsed) {
    const marker = `${this.locale}:${key}`;
    if (this.warned.has(marker)) return;
    this.warned.add(marker);
    this.onMissingKey({ locale: this.locale, key, fallbackUsed });
  }

  /**
   * Locale-aware date/time formatting. Returns "" for an invalid date so
   * callers can show a catalog-sourced "unknown time" label.
   * @param {string | number | Date} value
   * @param {Intl.DateTimeFormatOptions} [options]
   */
  formatDateTime(value, options = {}) {
    const date = toValidDate(value);
    if (!date) return "";
    const formatter = new Intl.DateTimeFormat(this.locale, {
      dateStyle: "medium",
      timeStyle: "short",
      ...options,
    });
    return formatter.format(date);
  }

  /**
   * @param {number} value
   * @param {Intl.NumberFormatOptions} [options]
   */
  formatNumber(value, options = {}) {
    if (!Number.isFinite(value)) return "";
    return new Intl.NumberFormat(this.locale, options).format(value);
  }
}

/**
 * @param {ConstructorParameters<typeof I18n>[0]} [options]
 */
export function createI18n(options) {
  return new I18n(options);
}

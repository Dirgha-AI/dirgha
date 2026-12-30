/**
 * Interface language — machine-local, like appearance (dsh's `locale`).
 *
 * English is the source of truth: every key's English string lives in the
 * component that uses it (as the i18next defaultValue), so untranslated
 * keys render their English text instead of a key name, and the `en`
 * resource table stays empty by construction. zh-CN carries the first
 * translated batch: the settings dialog, the sidebar, and the composer's
 * high-traffic strings. Coverage grows per key — never a blocker.
 */

import i18n from "i18next";
import { initReactI18next } from "react-i18next";

import { readStoredSetting, writeSetting } from "./settings/store";

export const LOCALES = [
  { value: "en", label: "English" },
  { value: "zh-CN", label: "简体中文" },
] as const;

export type Locale = (typeof LOCALES)[number]["value"];

// zh-CN ships as its own chunk (i18n.zh-CN.ts); it is fetched only when that
// locale is actually used, so English users never download the table.
let zhCnBundle: Promise<void> | null = null;

function loadZhCn(): Promise<void> {
  zhCnBundle ??= import("./i18n.zh-CN").then(({ ZH_CN }) => {
    i18n.addResourceBundle("zh-CN", "translation", ZH_CN, true, true);
  });
  return zhCnBundle;
}

function syncDocumentLanguage(locale: string): void {
  if (typeof document !== "undefined") document.documentElement.lang = locale;
}

async function applyLocale(locale: Locale): Promise<void> {
  if (locale === "zh-CN") await loadZhCn();
  await i18n.changeLanguage(locale);
}

function readLocale(): Locale {
  try {
    // "Unset" follows the OS; "set" is whatever the user picked, validated
    // by the desktop settings schema.
    const stored = readStoredSetting<string>("locale");
    if (stored && LOCALES.some((locale) => locale.value === stored)) {
      return stored as Locale;
    }
  } catch {
    // Preferences must never block startup.
  }
  return typeof navigator !== "undefined" &&
    navigator.language?.toLowerCase().startsWith("zh")
    ? "zh-CN"
    : "en";
}

export function setLocale(locale: Locale): void {
  try {
    writeSetting("locale", locale);
  } catch {
    // The session still honours the choice.
  }
  void applyLocale(locale);
}

export function initI18n(): typeof i18n {
  if (!i18n.isInitialized) {
    const locale = readLocale();
    void i18n.use(initReactI18next).init({
      lng: locale,
      fallbackLng: "en",
      resources: {
        en: { translation: {} },
      },
      interpolation: { escapeValue: false },
      // English lives inline as defaultValue at each call site.
      returnEmptyString: false,
    });
    // English renders while the zh-CN table loads; the language change then
    // re-renders every translated surface.
    // Translations load asynchronously; listen to actual language changes so
    // the document remains correct even when the zh-CN table is preloaded.
    i18n.on("languageChanged", syncDocumentLanguage);
    syncDocumentLanguage(locale);
    if (locale === "zh-CN") void applyLocale(locale);
  }
  return i18n;
}

/**
 * Reset for tests: switch to a known language. Await it when the locale has a
 * lazily loaded table (zh-CN).
 */
export function __setLocaleForTests(locale: Locale): Promise<void> {
  // In tests the zh-CN table is registered up front (i18n-test-setup.ts), so
  // the switch can happen synchronously; awaiting still works either way.
  if (locale === "en" || i18n.hasResourceBundle("zh-CN", "translation")) {
    return i18n.changeLanguage(locale).then(() => undefined);
  }
  return applyLocale(locale);
}

/**
 * Vitest setup: register the real zh-CN catalog once per test file so
 * `__setLocaleForTests("zh-CN")` can switch synchronously. The production
 * build still ships the table as its own chunk (see i18n.ts); tests do not
 * need to exercise the network-style fetch to assert translated output.
 */
import i18n from "i18next";

import { initI18n } from "./i18n";
import { ZH_CN } from "./i18n.zh-CN";

initI18n();
if (!i18n.hasResourceBundle("zh-CN", "translation")) {
  i18n.addResourceBundle("zh-CN", "translation", ZH_CN, true, true);
}

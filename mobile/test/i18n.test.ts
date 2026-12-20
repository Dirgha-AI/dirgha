import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CATALOGS,
  DEFAULT_LOCALE,
  EN_CATALOG,
  ES_CATALOG,
  SUPPORTED_LOCALES,
} from "../www/i18n/catalog.js";
import { createI18n, normalizeLocale } from "../www/i18n/i18n.js";
import { renderMobileShell } from "../www/ui/shell.js";
import { projectFile } from "./project-file.js";

const MOBILE_WWW = projectFile("www");

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...listSourceFiles(full));
    else if (name.endsWith(".js")) files.push(full);
  }
  return files;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

describe("i18n t() and fallback", () => {
  it("interpolates catalog strings and locale-aware formats", () => {
    const t = createI18n({ locale: "en", onMissingKey: () => {} });
    expect(t.t("theme.current", { theme: "Dark" })).toBe("Theme: Dark");
    expect(t.t("app.title")).toBe("Dirgha");
  });

  it("uses the second locale when available", () => {
    const t = createI18n({ locale: "es", onMissingKey: () => {} });
    expect(t.t("runs.title")).toBe("Ejecuciones");
    expect(t.t("banner.retry")).toBe("Reintentar");
    expect(t.locale).toBe("es");
  });

  it("falls back to en and warns when a locale key is missing", () => {
    const warnings: Array<{ locale: string; key: string; fallbackUsed: boolean }> = [];
    const t = createI18n({
      locale: "es",
      catalogs: { en: { "only.en": "English {n}" }, es: {} },
      onMissingKey: (info) => warnings.push(info),
    });
    expect(t.t("only.en", { n: 2 })).toBe("English 2");
    expect(t.t("only.en", { n: 3 })).toBe("English 3");
    expect(warnings).toEqual([{ locale: "es", key: "only.en", fallbackUsed: true }]);
  });

  it("returns the key and warns when neither locale has it", () => {
    const onMissingKey = vi.fn();
    const t = createI18n({ locale: "en", onMissingKey });
    expect(t.t("missing.key")).toBe("missing.key");
    expect(onMissingKey).toHaveBeenCalledWith({
      locale: "en",
      key: "missing.key",
      fallbackUsed: false,
    });
  });

  it("normalizes unknown locales to the default", () => {
    expect(normalizeLocale("fr-FR")).toBe(DEFAULT_LOCALE);
    expect(normalizeLocale("es-MX")).toBe("es");
    expect(normalizeLocale(undefined)).toBe(DEFAULT_LOCALE);
    const t = createI18n({ locale: "fr", onMissingKey: () => {} });
    expect(t.locale).toBe("en");
  });

  it("formats dates and numbers with the active locale", () => {
    const en = createI18n({ locale: "en", onMissingKey: () => {} });
    const es = createI18n({ locale: "es", onMissingKey: () => {} });
    const date = "2026-12-19T10:30:00.000Z";
    const enDate = en.formatDateTime(date, { timeZone: "UTC" });
    const esDate = es.formatDateTime(date, { timeZone: "UTC" });
    expect(enDate).toBe(
      new Intl.DateTimeFormat("en", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }).format(new Date(date)),
    );
    expect(esDate).toBe(
      new Intl.DateTimeFormat("es", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }).format(new Date(date)),
    );
    expect(enDate).not.toBe(esDate);

    const enNumber = en.formatNumber(1234.5);
    const esNumber = es.formatNumber(1234.5);
    expect(enNumber).not.toBe(esNumber);
    expect(esNumber).toBe(new Intl.NumberFormat("es").format(1234.5));
    expect(en.formatDateTime("not a date")).toBe("");
    expect(en.formatNumber(Number.NaN)).toBe("");
  });
});

describe("catalog completeness and no hardcoded leaks", () => {
  it("has the same complete key set in en and es", () => {
    expect([...SUPPORTED_LOCALES]).toEqual(["en", "es"]);
    expect(Object.keys(CATALOGS).sort()).toEqual(["en", "es"]);
    expect(Object.keys(EN_CATALOG).sort()).toEqual(Object.keys(ES_CATALOG).sort());
    for (const catalog of [EN_CATALOG, ES_CATALOG]) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(typeof value, key).toBe("string");
        expect(value.trim().length, key).toBeGreaterThan(0);
      }
    }
  });

  it("defines every key referenced by t() and dynamic status/theme keys", () => {
    const files = listSourceFiles(MOBILE_WWW);
    const referenced = new Set<string>();
    for (const file of files) {
      if (file.endsWith("catalog.js")) continue;
      const code = stripComments(readFileSync(file, "utf8"));
      for (const match of code.matchAll(/\bi18n\.t\(\s*["']([^"']+)["']/g)) {
        referenced.add(match[1]);
      }
      for (const match of code.matchAll(/(?<![.\w])t\(\s*["']([^"']+)["']/g)) {
        referenced.add(match[1]);
      }
    }
    expect(referenced.size).toBeGreaterThan(0);
    for (const key of referenced) {
      expect(EN_CATALOG[key], `en:${key}`).toBeTypeOf("string");
      expect(ES_CATALOG[key], `es:${key}`).toBeTypeOf("string");
    }

    const dynamicKeys = [
      ...["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"].map(
        (status) => `runs.status.${status}`,
      ),
      ...["pending", "approved", "refused", "expired"].map(
        (status) => `approvals.status.${status}`,
      ),
      ...["system", "light", "dark"].map((theme) => `theme.${theme}`),
      ...["miss", "expired", "version-mismatch", "corrupt", "invalid-response"].map(
        (reason) => `offline.reason.${reason}`,
      ),
    ];
    for (const key of dynamicKeys) {
      expect(EN_CATALOG[key], `en:${key}`).toBeTypeOf("string");
      expect(ES_CATALOG[key], `es:${key}`).toBeTypeOf("string");
    }
  });

  it("renders only catalog-derived static labels (sentinel catalog)", () => {
    const sentinel = Object.fromEntries(
      Object.keys(EN_CATALOG).map((key) => [key, `⟦${key}⟧`]),
    );
    const t = createI18n({
      locale: "en",
      catalogs: { en: sentinel, es: sentinel },
      onMissingKey: () => {},
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    renderMobileShell(
      container,
      {
        i18n: t,
        theme: "system",
        runs: {
          status: "offline",
          savedAt: Date.parse("2026-12-19T10:00:00.000Z"),
          items: [{ id: "r1", title: "Fix parser", status: "running" }],
        },
        approvals: {
          status: "offline",
          savedAt: Date.parse("2026-12-19T10:00:00.000Z"),
          items: [{ id: "a1", action: "shell", target: "npm test", status: "pending" }],
        },
      },
      { onRefresh: () => {} },
    );

    expect(container.querySelector(".m-app-title")?.textContent).toBe("⟦app.title⟧");
    expect(container.querySelector(".m-theme-toggle")?.textContent).toBe("⟦theme.current⟧");
    expect(container.querySelector(".m-theme-toggle")?.getAttribute("aria-label")).toBe(
      "⟦theme.toggle⟧",
    );
    expect(container.querySelector(".m-banner-text")?.textContent).toBe("⟦banner.offline⟧");
    expect(container.querySelector(".m-refresh")?.textContent).toBe("⟦banner.retry⟧");
    expect([...container.querySelectorAll(".m-section-title")].map((node) => node.textContent)).toEqual([
      "⟦runs.title⟧",
      "⟦approvals.title⟧",
    ]);
    expect(container.querySelector(".m-run-row")?.getAttribute("aria-label")).toBe(
      "⟦a11y.openRun⟧",
    );
    expect(container.querySelector(".m-approval-row")?.getAttribute("aria-label")).toBe(
      "⟦a11y.openApproval⟧",
    );
    expect(container.querySelector(".m-run-title")?.textContent).toBe("Fix parser");
    expect(container.querySelector(".m-footer")?.textContent).toBe("⟦footer.cacheNotice⟧");
    document.body.innerHTML = "";
  });

  it("has no hardcoded visible label literals in the shell renderer or app entry", () => {
    const labelPattern =
      /\b(Runs|Approvals|Offline|Retry|Theme|Light|Dark|System|Live|Queued|Running|Pending|Approved|Refused|Expired|Succeeded|Failed|Cancelled|No runs|No approvals)\b/;
    for (const relative of ["ui/shell.js", "app.js"]) {
      const source = stripComments(readFileSync(join(MOBILE_WWW, relative), "utf8"));
      for (const match of source.matchAll(/(["'`])([^"'`]*)\1/g)) {
        const literal = match[2];
        expect(labelPattern.test(literal), `${relative}: ${literal}`).toBe(false);
      }
    }
  });
});

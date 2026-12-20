import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../www/cache/storage.js";
import { projectFile } from "./project-file.js";
import {
  DEFAULT_THEME_PREFERENCE,
  ThemeController,
  applyTheme,
  isThemePreference,
  nextTheme,
  normalizeThemePreference,
  resolveTheme,
} from "../www/theme/theme.js";

const TOKENS = JSON.parse(readFileSync(projectFile("design/tokens.json"), "utf8"));

const CSS = readFileSync(projectFile("www/styles.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const HTML = readFileSync(projectFile("www/index.html"), "utf8");

/** Declarations inside the first `{ ... }` following `selector`. */
function declarationsAfter(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(selector);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  let depth = 0;
  let bodyStart = -1;
  let index = start;
  for (; index < css.length; index += 1) {
    if (css[index] === "{") {
      depth += 1;
      if (depth === 1) bodyStart = index + 1;
    } else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const body = css.slice(bodyStart, index);
  const declarations = new Map<string, string>();
  for (const match of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
    declarations.set(match[1].trim(), match[2].replace(/\s+/g, " ").trim());
  }
  return declarations;
}

describe("theme preference", () => {
  it("resolves system, light and dark preferences", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("bogus", false)).toBe("light");
    expect(isThemePreference("system")).toBe(true);
    expect(isThemePreference("sepia")).toBe(false);
    expect(normalizeThemePreference("sepia")).toBe(DEFAULT_THEME_PREFERENCE);
  });

  it("cycles system -> light -> dark -> system", () => {
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
    expect(nextTheme("unknown")).toBe("light");
  });

  it("applies data-theme and persists through the injected storage", async () => {
    const storage = new MemoryStorage();
    const root = document.createElement("html");
    const controller = new ThemeController({ storage, root });

    expect(await controller.load()).toBe("system");
    expect(root.getAttribute("data-theme")).toBe("system");

    await controller.set("dark");
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(await storage.getItem("dirgha.mobile.theme")).toBe("dark");

    const toggled = await controller.toggle();
    expect(toggled).toEqual({ preference: "system", persisted: true });
    expect(root.getAttribute("data-theme")).toBe("system");
    expect(await storage.getItem("dirgha.mobile.theme")).toBe("system");

    await controller.toggle();
    expect(controller.preference).toBe("light");
    await controller.toggle();
    expect(controller.preference).toBe("dark");
    await controller.toggle();
    expect(controller.preference).toBe("system");
  });

  it("loads a stored preference and fails closed on invalid values", async () => {
    const storage = new MemoryStorage();
    const root = document.createElement("html");
    await storage.setItem("dirgha.mobile.theme", "dark");
    const controller = new ThemeController({ storage, root });
    expect(await controller.load()).toBe("dark");
    expect(root.getAttribute("data-theme")).toBe("dark");

    await storage.setItem("dirgha.mobile.theme", "neon");
    expect(await controller.load()).toBe("system");
    expect(root.getAttribute("data-theme")).toBe("system");
    expect(applyTheme(root, "bogus")).toBe("system");
  });

  it("keeps the session theme when persistence fails", async () => {
    const failing = {
      async getItem() {
        throw new Error("storage disabled");
      },
      async setItem() {
        throw new Error("quota");
      },
      async removeItem() {},
    };
    const root = document.createElement("html");
    const controller = new ThemeController({ storage: failing, root });
    expect(await controller.load()).toBe("system");
    expect(await controller.set("light")).toEqual({ preference: "light", persisted: false });
    expect(root.getAttribute("data-theme")).toBe("light");
  });
});

describe("warm-mono theme and safe-area CSS", () => {
  it("uses viewport-fit=cover and loads the local stylesheet and app module", () => {
    expect(HTML).toContain("viewport-fit=cover");
    expect(HTML).toContain('href="./styles.css"');
    expect(HTML).toContain('src="./app.js"');
    expect(HTML).toContain('<div id="app"></div>');
  });

  it("declares warm-mono tokens matching design/tokens.json", () => {
    const root = declarationsAfter(CSS, ":root {");
    const color = TOKENS.color as Record<string, string>;
    const mapping: Array<[string, string]> = [
      ["paper", "--wm-paper"],
      ["paperWarm", "--wm-paper-warm"],
      ["paperDeep", "--wm-paper-deep"],
      ["shell", "--wm-shell"],
      ["raised", "--wm-raised"],
      ["ink", "--wm-ink"],
      ["inkSoft", "--wm-ink-soft"],
      ["inkMuted", "--wm-ink-muted"],
      ["hairline", "--wm-hairline"],
      ["dark", "--wm-dark"],
      ["darkRaised", "--wm-dark-raised"],
      ["darkBorder", "--wm-dark-border"],
      ["darkText", "--wm-dark-text"],
      ["darkMuted", "--wm-dark-muted"],
      ["accent", "--wm-accent"],
      ["accentHover", "--wm-accent-hover"],
      ["accentBright", "--wm-accent-bright"],
      ["blocked", "--wm-blocked"],
    ];
    for (const [token, cssVar] of mapping) {
      expect(root.get(cssVar)?.toLowerCase(), cssVar).toBe(color[token].toLowerCase());
    }
  });

  it("supports prefers-color-scheme and explicit light/dark theme toggles", () => {
    expect(CSS).toContain("@media (prefers-color-scheme: dark)");
    const fromMedia = declarationsAfter(CSS, ':root:not([data-theme="light"])');
    const fromAttribute = declarationsAfter(CSS, ':root[data-theme="dark"]');
    expect([...fromAttribute.keys()].sort()).toEqual([...fromMedia.keys()].sort());
    expect(fromMedia.get("color-scheme")).toBe("dark");
    expect(fromAttribute.get("color-scheme")).toBe("dark");
    for (const [key, value] of fromMedia) {
      expect(fromAttribute.get(key), key).toBe(value);
    }
    const light = declarationsAfter(CSS, ':root[data-theme="light"]');
    expect(light.get("color-scheme")).toBe("light");
    expect(declarationsAfter(CSS, ":root {").get("color-scheme")).toBe("light dark");
  });

  it("pads the shell with all four safe-area inset environment variables", () => {
    const app = declarationsAfter(CSS, ".m-app {");
    expect(app.get("padding-top")).toContain("env(safe-area-inset-top)");
    expect(app.get("padding-right")).toContain("env(safe-area-inset-right)");
    expect(app.get("padding-bottom")).toContain("env(safe-area-inset-bottom)");
    expect(app.get("padding-left")).toContain("env(safe-area-inset-left)");
    expect(app.get("min-width")).toBe("0");
    expect(app.get("max-width")).toBe("100%");
    expect(app.get("overflow-x")).toBe("hidden");
    expect(CSS).toContain("@media (max-width: 360px)");
    expect(CSS).toContain("min-height: 44px");
    expect(CSS).toContain("overflow-wrap: anywhere");
  });

  it("has no fixed pixel width wider than a 320px viewport", () => {
    const fixedWidths = [...CSS.matchAll(/(?:^|[;{\s])width\s*:\s*(\d+)px/g)].map((match) =>
      Number(match[1]),
    );
    expect(fixedWidths.filter((width) => width > 320)).toEqual([]);
    expect(CSS).not.toMatch(/min-width\s*:\s*(?:3[3-9]\d|[4-9]\d\d|\d{4,})px/);
  });
});

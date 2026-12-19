import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PALETTES, themes, listThemes, darkTheme } from "../theme.js";

const tokens = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../design/tokens.json", import.meta.url)), "utf8"),
);
const tokensPath = fileURLToPath(new URL("../../../design/tokens.json", import.meta.url));
void tokensPath;

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe("Dirgha Warm Mono CLI themes", () => {
  it("registers both monochrome themes in the catalogue", () => {
    const names = listThemes();
    expect(names).toContain("mono-dark");
    expect(names).toContain("mono-light");
    expect(Object.hasOwn(PALETTES, "mono-dark")).toBe(true);
    expect(Object.hasOwn(PALETTES, "mono-light")).toBe(true);
  });

  it("derives palette colours from design/tokens.json", () => {
    for (const name of ["mono-dark", "mono-light"] as const) {
      const source = tokens.cli[name];
      const palette = PALETTES[name];
      expect(palette.text.primary).toBe(source.text.primary);
      expect(palette.text.secondary).toBe(source.text.secondary);
      expect(palette.text.accent).toBe(source.text.accent);
      expect(palette.status.success).toBe(source.status.success);
      expect(palette.status.warning).toBe(source.status.warning);
      expect(palette.status.error).toBe(source.status.error);
      expect(palette.ui.active).toBe(source.ui.active);
      expect(palette.ui.comment).toBe(source.ui.comment);
      expect(palette.ui.symbol).toBe(source.ui.symbol);
      expect(palette.ui.focus).toBe(source.ui.focus);
      expect(palette.ui.dark).toBe(source.ui.dark);
      expect(palette.border.default).toBe(source.border);
      expect(palette.background.primary).toBe(source.background.primary);
      expect(palette.background.diff.added).toBe(source.background.diffAdded);
      expect(palette.background.diff.removed).toBe(source.background.diffRemoved);
      expect(palette.text.link).toBe(source.link);
    }
  });

  it("meets WCAG AA contrast on the theme background", () => {
    for (const name of ["mono-dark", "mono-light"] as const) {
      const palette = PALETTES[name];
      const bg = palette.background.primary;
      for (const [label, colour] of [
        ["text.primary", palette.text.primary],
        ["text.secondary", palette.text.secondary],
        ["text.accent", palette.text.accent],
        ["status.success", palette.status.success],
        ["status.warning", palette.status.warning],
        ["status.error", palette.status.error],
      ] as const) {
        expect(contrastRatio(colour, bg), `${name} ${label}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps the canonical palette readable on its surfaces", () => {
    // The shared colour roles are the source every surface copies from, so a
    // pair that fails here is wrong everywhere. Light ink sits on light
    // surfaces; the dark text roles sit on the dark ground. rgb() tints are
    // excluded: they only ever tint a fill, never carry text.
    const lightText = ["ink", "inkSoft", "inkMuted", "accent", "accentHover", "blocked"] as const;
    const lightSurfaces = ["paper", "paperWarm", "paperDeep", "shell", "raised"] as const;
    const darkText = ["darkText", "darkMuted", "accentBright"] as const;
    const darkSurfaces = ["ink", "darkRaised"] as const;
    // color.dark and color.darkText are DTCG aliases ({color.ink}); resolve one hop.
    const colorValue = (name: string): string => {
      const value = tokens.color[name];
      if (typeof value === "string") return value;
      const ref = /^\{color\.([\w]+)\}$/.exec(value.$value);
      return ref ? tokens.color[ref[1]] : value.$value;
    };
    const failures: string[] = [];
    for (const foreground of lightText) {
      for (const surface of lightSurfaces) {
        const ratio = contrastRatio(colorValue(foreground), colorValue(surface));
        if (ratio < 4.5) failures.push(`${foreground} on ${surface} = ${ratio.toFixed(2)}:1`);
      }
    }
    for (const foreground of darkText) {
      for (const surface of darkSurfaces) {
        const ratio = contrastRatio(colorValue(foreground), colorValue(surface));
        if (ratio < 4.5) failures.push(`${foreground} on ${surface} = ${ratio.toFixed(2)}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("provides complete ANSI token tables matching the Theme shape", () => {
    const keys = Object.keys(darkTheme).sort();
    for (const name of ["mono-dark", "mono-light"] as const) {
      const theme = themes[name];
      expect(Object.keys(theme).sort()).toEqual(keys);
      for (const value of Object.values(theme)) {
        expect(typeof value).toBe("string");
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps desktop warm tokens aligned with design/tokens.json", () => {
    const desktopCss = readFileSync(
      fileURLToPath(new URL("../../../desktop/src/styles/tokens.css", import.meta.url)),
      "utf8",
    );
    const pairs: Array<[keyof typeof tokens.color, string]> = [
      ["paper", "--surface-sidebar"],
      ["paperWarm", "--surface-sidebar-strong"],
      ["shell", "--surface-shell"],
      ["raised", "--surface-raised"],
      ["ink", "--text-primary"],
      ["inkSoft", "--text-secondary"],
      ["hairline", "--border-strong"],
      ["accent", "--signal"],
      ["accentHover", "--signal-strong"],
      ["blocked", "--danger"],
      ["darkRaised", "--surface-terminal-raised"],
      ["darkBorder", "--border-terminal"],
    ];
    for (const [token, cssVar] of pairs) {
      expect(desktopCss, `${cssVar} must match design/tokens.json ${token}`).toContain(
        `${cssVar}: ${tokens.color[token]};`,
      );
    }
  });

  it("keeps generated CLI theme data in sync with design/tokens.json", () => {
    const script = fileURLToPath(new URL("../../../scripts/build-design-tokens.mjs", import.meta.url));
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });
});

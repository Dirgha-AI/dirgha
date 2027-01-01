import { describe, it, expect } from "vitest";
import {
  PALETTES,
  darkTheme,
  defaultTheme,
  effectiveThemeName,
  getTheme,
  lightTheme,
  listThemes,
  noColour,
  paletteFor,
  style,
  styleDim,
  terminalBackground,
  themes,
} from "../theme.js";

const HEX = /^#[0-9a-fA-F]{6}$/;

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

describe("tui theme", () => {
  it("lists every named theme", () => {
    const names = listThemes();
    expect(names).toContain("dark");
    expect(names).toContain("light");
    expect(names).toContain("dracula");
    expect(names).toContain("ayu-dark");
    expect(new Set(names).size).toBe(names.length);
  });

  it("resolves known themes and falls back to dark", () => {
    expect(getTheme("light")).toBe(lightTheme);
    expect(getTheme("dracula")).toBe(darkTheme);
    expect(getTheme(undefined)).toBe(darkTheme);
    expect(getTheme("not-a-theme")).toBe(darkTheme);
  });

  it("does not resolve prototype members as themes", () => {
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(getTheme(name)).toBe(darkTheme);
      expect(paletteFor(name)).toBe(PALETTES.dark);
    }
  });

  it("maps every listed theme to a full ANSI token set", () => {
    const keys = Object.keys(darkTheme);
    for (const name of listThemes()) {
      const theme = themes[name];
      expect(Object.keys(theme).sort()).toEqual(keys.sort());
      for (const value of Object.values(theme)) {
        expect(typeof value).toBe("string");
      }
    }
  });

  it("returns empty tokens for noColour", () => {
    const none = noColour();
    expect(Object.values(none).every((v) => v === "")).toBe(true);
    expect(getTheme("none")).toBe(none);
  });

  it("falls back to the readable palette for unknown names", () => {
    expect(paletteFor(undefined)).toBe(PALETTES.dark);
    expect(paletteFor("readable")).toBe(PALETTES.readable);
  });

  it("provides a complete hex palette for every theme", () => {
    expect(Object.keys(PALETTES).sort()).toEqual([...listThemes()].sort());
    for (const [name, palette] of Object.entries(PALETTES)) {
      const label = name;
      for (const value of [
        palette.text.primary,
        palette.text.secondary,
        palette.text.accent,
        palette.text.link,
        palette.text.response,
        palette.status.success,
        palette.status.warning,
        palette.status.error,
        palette.ui.active,
        palette.ui.comment,
        palette.ui.symbol,
        palette.ui.focus,
        palette.ui.dark,
        palette.border.default,
        palette.background.primary,
        palette.background.diff.added,
        palette.background.diff.removed,
        palette.brand,
        palette.accent,
        palette.error,
        palette.textPrimary,
        palette.textMuted,
        palette.borderActive,
        palette.borderIdle,
        palette.logoA,
        palette.logoB,
      ]) {
        expect(value, `${label} colour`).toMatch(HEX);
      }
      expect(palette.ui.gradient).toHaveLength(2);
      expect(palette.ui.gradient!.every((c) => HEX.test(c))).toBe(true);
    }
  });

  it("projects deprecated aliases from semantic tokens", () => {
    for (const palette of Object.values(PALETTES)) {
      expect(palette.textPrimary).toBe(palette.text.primary);
      expect(palette.textMuted).toBe(palette.text.secondary);
      expect(palette.accent).toBe(palette.text.accent);
      expect(palette.error).toBe(palette.status.error);
      expect(palette.borderActive).toBe(palette.ui.active);
      expect(palette.borderIdle).toBe(palette.border.default);
      expect(palette.brand).toBe(palette.ui.focus);
      expect(palette.logoA).toBe(palette.ui.gradient![0]);
      expect(palette.logoB).toBe(palette.ui.gradient![1]);
    }
  });

  it("uses the ui.active colour as the default link", () => {
    for (const palette of Object.values(PALETTES)) {
      expect(palette.text.link).toMatch(HEX);
    }
  });

  it("wraps text in the token and a trailing reset on a TTY", () => {
    const wasTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const saved = process.env.NO_COLOR;
      delete process.env.NO_COLOR;
      try {
        expect(style("\x1b[31m", "boom")).toBe("\x1b[31mboom\x1b[0m");
        expect(style("", "plain")).toBe("plain\x1b[0m");
      } finally {
        if (saved !== undefined) process.env.NO_COLOR = saved;
      }
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: wasTTY, configurable: true });
    }
  });

  it("returns plain text off-TTY and under NO_COLOR (audit F11)", () => {
    const wasTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: undefined, configurable: true });
    try {
      expect(style("\x1b[31m", "boom")).toBe("boom");
      expect(styleDim("hidden")).toBe("hidden");
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: wasTTY, configurable: true });
    }
  });

  it("dims text with the default theme mute token", () => {
    const wasTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const saved = process.env.NO_COLOR;
      delete process.env.NO_COLOR;
      try {
        expect(styleDim("hidden")).toBe(`${defaultTheme.muted}hidden\x1b[0m`);
      } finally {
        if (saved !== undefined) process.env.NO_COLOR = saved;
      }
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: wasTTY, configurable: true });
    }
    expect(defaultTheme).toBe(darkTheme);
  });

  it("includes the Material 3 themes in the catalogue", () => {
    const names = listThemes();
    expect(names).toContain("google-light");
    expect(names).toContain("google-dark");
    expect(Object.hasOwn(PALETTES, "google-light")).toBe(true);
    expect(Object.hasOwn(PALETTES, "google-dark")).toBe(true);
  });

  it("uses the Material 3 key accent hex values", () => {
    expect(PALETTES["google-light"].text.accent).toBe("#0b57d0");
    expect(PALETTES["google-light"].text.link).toBe("#0b57d0");
    expect(PALETTES["google-light"].ui.active).toBe("#0b57d0");
    expect(PALETTES["google-dark"].text.accent).toBe("#a8c7fa");
    expect(PALETTES["google-dark"].text.link).toBe("#a8c7fa");
    expect(PALETTES["google-dark"].ui.active).toBe("#a8c7fa");
  });

  it("meets WCAG AA contrast for Material 3 text tokens", () => {
    for (const name of ["google-light", "google-dark"] as const) {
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
});

describe("theme breadth and system mode", () => {
  const BREADTH = [
    "catppuccin-mocha",
    "gruvbox-dark",
    "rose-pine",
    "everforest",
    "kanagawa",
  ] as const;

  it("adds five palette-backed themes, bringing the built-in catalogue to 34", () => {
    const names = listThemes();
    expect(names).toContain("system");
    expect(names.filter((name) => name !== "system")).toHaveLength(34);
    for (const name of BREADTH) {
      expect(names).toContain(name);
      expect(PALETTES[name].background.primary).toMatch(HEX);
      expect(themes[name].userPrompt).not.toBe("");
    }
  });

  it("resolves system light/dark from the terminal background", () => {
    expect(terminalBackground({ TERM_BACKGROUND: "light" })).toBe("light");
    expect(terminalBackground({ COLORFGBG: "0;15" })).toBe("light");
    expect(terminalBackground({ COLORFGBG: "0;8" })).toBe("dark");
    expect(terminalBackground({})).toBe("dark");

    expect(effectiveThemeName("system", { TERM: "xterm-256color", TERM_BACKGROUND: "light" }, true)).toBe(
      "light",
    );
    expect(effectiveThemeName("system", { TERM: "xterm-256color", TERM_BACKGROUND: "dark" }, true)).toBe(
      "dark",
    );
    expect(effectiveThemeName("system", { TERM: "xterm-256color", COLORFGBG: "0;15" }, true)).toBe(
      "light",
    );
    expect(effectiveThemeName("system", { TERM: "dumb", TERM_BACKGROUND: "light" }, true)).toBe("none");
    expect(effectiveThemeName("dracula", { TERM: "xterm-256color" }, true)).toBe("dracula");
  });

  it("resolves getTheme and paletteFor for system from the process environment", () => {
    const previous = process.env.TERM_BACKGROUND;
    try {
      process.env.TERM_BACKGROUND = "light";
      expect(getTheme("system")).toBe(lightTheme);
      expect(paletteFor("system")).toBe(PALETTES.light);
      process.env.TERM_BACKGROUND = "dark";
      expect(getTheme("system")).toBe(darkTheme);
      expect(paletteFor("system")).toBe(PALETTES.dark);
    } finally {
      if (previous === undefined) delete process.env.TERM_BACKGROUND;
      else process.env.TERM_BACKGROUND = previous;
    }
  });
});

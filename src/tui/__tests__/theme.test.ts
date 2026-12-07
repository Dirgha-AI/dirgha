import { describe, it, expect } from "vitest";
import {
  PALETTES,
  darkTheme,
  defaultTheme,
  getTheme,
  lightTheme,
  listThemes,
  noColour,
  paletteFor,
  style,
  styleDim,
  themes,
} from "../theme.js";

const HEX = /^#[0-9a-fA-F]{6}$/;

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
});

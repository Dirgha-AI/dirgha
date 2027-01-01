import { describe, expect, it } from "vitest";
import * as React from "react";
import { renderToString } from "ink";
import {
  PALETTES,
  effectiveThemeName,
  getTheme,
  isColorEnabled,
  isPlainEnv,
  listThemes,
  style,
  themes,
} from "../theme.js";
import {
  PLAIN_KEYBOARD_HINTS,
  createPlainRenderer,
  isPlainMode,
  isReducedMotion,
  stripAnsi,
} from "../plain.js";
import { resolveThemeByName } from "../theme-loader.js";
import { parseFlags } from "../../cli/flags.js";
import { loadConfig } from "../../cli/config.js";
import { CLI_HELP } from "../../cli/help-text.js";
import type { AgentEvent } from "../../kernel/types.js";
import { ThemeProvider } from "../ink/theme-context.js";
import { ProviderPicker } from "../ink/components/ProviderPicker.js";

const HEX = /^#[0-9a-fA-F]{6}$/;
const NEW_THEMES = [
  "default",
  "high-contrast-light",
  "high-contrast-dark",
  "colorblind-safe",
  "monochrome",
] as const;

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

function semanticColours(name: (typeof NEW_THEMES)[number]): Array<[string, string]> {
  const p = PALETTES[name];
  return [
    ["text.primary", p.text.primary],
    ["text.secondary", p.text.secondary],
    ["text.accent", p.text.accent],
    ["text.link", p.text.link],
    ["status.success", p.status.success],
    ["status.warning", p.status.warning],
    ["status.error", p.status.error],
  ];
}

describe("accessibility themes", () => {
  it("registers named accessible themes alongside the existing catalogue", () => {
    const names = listThemes();
    for (const name of NEW_THEMES) {
      expect(names).toContain(name);
      expect(Object.hasOwn(PALETTES, name)).toBe(true);
      expect(Object.hasOwn(themes, name)).toBe(true);
    }
    expect(names).toContain("readable");
    expect(names).toContain("none");
    expect(new Set(names).size).toBe(names.length);
  });

  it("exposes complete semantic hex palettes for the new themes", () => {
    for (const name of NEW_THEMES) {
      const palette = PALETTES[name];
      expect(palette.background.primary).toMatch(HEX);
      for (const [, colour] of semanticColours(name)) {
        expect(colour, `${name}`).toMatch(HEX);
      }
      expect(palette.ui.gradient).toHaveLength(2);
      expect(palette.ui.gradient!.every((c) => HEX.test(c))).toBe(true);
    }
  });

  it("meets WCAG AAA (>= 7:1) for high-contrast light and dark", () => {
    for (const name of ["high-contrast-light", "high-contrast-dark"] as const) {
      const bg = PALETTES[name].background.primary;
      for (const [label, colour] of semanticColours(name)) {
        expect(contrastRatio(colour, bg), `${name} ${label}`).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it("keeps secondary text aliases at WCAG AA on every selectable primary surface", () => {
    const selectable = Object.entries(PALETTES);
    expect(selectable).toHaveLength(35);

    // Declared-color geometry only. Terminal background calibration and Ink's
    // dimColor rendering are deliberately outside this test's claim.
    for (const [name, palette] of selectable) {
      const background = palette.background.primary;
      for (const [role, foreground] of [
        ["text.secondary", palette.text.secondary],
        ["textMuted alias", palette.textMuted],
      ] as const) {
        expect(
          contrastRatio(foreground, background),
          `${name} ${role} on background.primary`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("renders provider control help with every selectable theme", () => {
    const entries = Object.keys(PALETTES);
    expect(entries).toHaveLength(35);

    for (const name of entries) {
      const frame = stripAnsi(renderToString(
        React.createElement(
          ThemeProvider,
          { activeTheme: name },
          React.createElement(ProviderPicker, {
            providers: [{
              id: "mock",
              label: "Mock provider",
              modelCount: 2,
              hasKey: true,
              blurb: "Secondary description",
            }],
            onPick: () => {},
            onCancel: () => {},
          }),
        ),
      ));
      expect(frame, `${name} provider content`).toContain("Mock provider");
      expect(frame, `${name} secondary description`).toContain("Secondary description");
      expect(frame, `${name} model count`).toContain("2 models");
      expect(frame, `${name} navigation help`).toContain("nav");
      expect(frame, `${name} model-stage help`).toContain("models");
      expect(frame, `${name} filter help`).toContain("filter");
      expect(frame, `${name} escape help`).toContain("cancel");
    }
  });

  it("meets WCAG AA (>= 4.5:1) for default, colorblind-safe and monochrome", () => {
    for (const name of ["default", "colorblind-safe", "monochrome"] as const) {
      const bg = PALETTES[name].background.primary;
      for (const [label, colour] of semanticColours(name)) {
        expect(contrastRatio(colour, bg), `${name} ${label}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps colorblind-safe status colours blue/yellow/vermillion (no red/green pair)", () => {
    const p = PALETTES["colorblind-safe"];
    expect(p.status.success).toBe("#56B4E9");
    expect(p.status.warning).toBe("#F0E442");
    expect(p.status.error).toBe("#D55E00");
  });

  it("keeps monochrome achromatic and its ANSI table colour-free", () => {
    for (const [, colour] of semanticColours("monochrome")) {
      const r = colour.slice(1, 3);
      const g = colour.slice(3, 5);
      const b = colour.slice(5, 7);
      expect(r).toBe(g);
      expect(g).toBe(b);
    }
    // No SGR colour codes (30-37/90-97 foreground, 38; extended colour).
    for (const token of Object.values(themes.monochrome)) {
      expect(token).not.toMatch(/\x1b\[[0-9;]*(?:3[0-7]|9[0-7]|38[;:])/);
    }
  });

  it("resolves the new baked-in themes through the user theme loader", () => {
    for (const name of NEW_THEMES) {
      expect(resolveThemeByName(name)).toBe(getTheme(name));
    }
    expect(resolveThemeByName("system")).toBe(getTheme("system"));
  });
});

describe("colour suppression", () => {
  const ttyEnv = { TERM: "xterm-256color" };

  it("disables colour for NO_COLOR, TERM=dumb, plain mode and non-TTY", () => {
    expect(isColorEnabled(ttyEnv, true)).toBe(true);
    expect(isColorEnabled({ ...ttyEnv, NO_COLOR: "1" }, true)).toBe(false);
    expect(isColorEnabled({ ...ttyEnv, NO_COLOR: "" }, true)).toBe(false);
    expect(isColorEnabled({ TERM: "dumb" }, true)).toBe(false);
    expect(isColorEnabled({ ...ttyEnv, DIRGHA_PLAIN: "1" }, true)).toBe(false);
    expect(isColorEnabled({ ...ttyEnv, DIRGHA_SCREEN_READER: "true" }, true)).toBe(false);
    expect(isColorEnabled(ttyEnv, false)).toBe(false);
  });

  it("flags plain environments", () => {
    expect(isPlainEnv({ TERM: "dumb" })).toBe(true);
    expect(isPlainEnv({ DIRGHA_PLAIN: "1" })).toBe(true);
    expect(isPlainEnv({ DIRGHA_SCREEN_READER: "yes" })).toBe(true);
    expect(isPlainEnv({ TERM: "xterm" })).toBe(false);
  });

  it("resolves suppressed colour to the none theme", () => {
    expect(effectiveThemeName("high-contrast-dark", ttyEnv, true)).toBe("high-contrast-dark");
    expect(effectiveThemeName("high-contrast-dark", { ...ttyEnv, NO_COLOR: "1" }, true)).toBe("none");
    expect(effectiveThemeName("high-contrast-dark", { TERM: "dumb" }, true)).toBe("none");
    expect(effectiveThemeName("unknown", ttyEnv, true)).toBe("dark");
  });

  it("style() emits no ANSI escapes under NO_COLOR / TERM=dumb / plain", () => {
    const wasTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    const saved = {
      NO_COLOR: process.env.NO_COLOR,
      TERM: process.env.TERM,
      DIRGHA_PLAIN: process.env.DIRGHA_PLAIN,
    };
    try {
      delete process.env.NO_COLOR;
      delete process.env.DIRGHA_PLAIN;
      process.env.TERM = "xterm-256color";
      expect(style("\x1b[31m", "red")).toBe("\x1b[31mred\x1b[0m");

      for (const env of [
        { NO_COLOR: "1" },
        { TERM: "dumb" },
        { DIRGHA_PLAIN: "1" },
      ]) {
        Object.assign(process.env, env);
        const out = style("\x1b[31m", "plain text");
        expect(out).toBe("plain text");
        expect(out).not.toMatch(/\x1b/);
        delete process.env.NO_COLOR;
        delete process.env.DIRGHA_PLAIN;
        process.env.TERM = "xterm-256color";
      }
    } finally {
      if (saved.NO_COLOR === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = saved.NO_COLOR;
      if (saved.TERM === undefined) delete process.env.TERM;
      else process.env.TERM = saved.TERM;
      if (saved.DIRGHA_PLAIN === undefined) delete process.env.DIRGHA_PLAIN;
      else process.env.DIRGHA_PLAIN = saved.DIRGHA_PLAIN;
      Object.defineProperty(process.stdout, "isTTY", { value: wasTTY, configurable: true });
    }
  });
});

describe("plain / screen-reader mode", () => {
  it("activates from config screenReaderMode or env", () => {
    expect(isPlainMode({ screenReaderMode: true }, {})).toBe(true);
    expect(isPlainMode({}, { DIRGHA_PLAIN: "1" })).toBe(true);
    expect(isPlainMode({}, { TERM: "dumb" })).toBe(true);
    expect(isPlainMode({}, { TERM: "xterm-256color" })).toBe(false);
  });

  it("activates reduced motion from config or env", () => {
    expect(isReducedMotion({ reducedMotion: true }, {})).toBe(true);
    expect(isReducedMotion({}, { DIRGHA_REDUCED_MOTION: "1" })).toBe(true);
    expect(isReducedMotion({}, {})).toBe(false);
  });

  it("renders linear event output with no ANSI, spinner frames or box drawing", () => {
    const chunks: string[] = [];
    const render = createPlainRenderer({
      showThinking: true,
      write: (chunk) => chunks.push(chunk),
    });
    const events: AgentEvent[] = [
      { type: "thinking_start" },
      { type: "thinking_delta", delta: "considering" },
      { type: "thinking_end" },
      { type: "text_start" },
      { type: "text_delta", delta: "hello world" },
      { type: "text_end" },
      { type: "tool_exec_start", id: "t1", name: "fs_read", input: { path: "/tmp/x" } },
      { type: "tool_exec_end", id: "t1", output: "ok", isError: false, durationMs: 12 },
      { type: "tool_exec_start", id: "t2", name: "shell", input: { command: "false" } },
      { type: "tool_exec_end", id: "t2", output: "boom", isError: true, durationMs: 3 },
      { type: "error", message: "failed" },
      { type: "turn_end", turnId: "turn-1", stopReason: "stop" },
      { type: "agent_end", sessionId: "s1", stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0 } },
    ];
    for (const ev of events) render(ev);
    const out = chunks.join("");

    expect(out).not.toMatch(/\x1b/);
    expect(out).not.toMatch(/[\u2800-\u28FF]/); // braille spinner frames
    expect(out).not.toMatch(/[\u2500-\u257F]/); // box drawing
    expect(out).not.toMatch(/\?1049[hl]/); // alternate screen
    expect(out).toContain("[thinking] considering");
    expect(out).toContain("hello world");
    expect(out).toContain("[tool] fs_read /tmp/x");
    expect(out).toContain("[tool done] fs_read 12ms");
    expect(out).toContain("[tool error] shell 3ms");
    expect(out).toContain("[error] failed");
    expect(PLAIN_KEYBOARD_HINTS).toContain("Plain mode:");
    expect(PLAIN_KEYBOARD_HINTS).toContain("/help");
  });

  it("stripAnsi removes CSI/OSC sequences", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m \x1b]0;title\x07ok")).toBe("red ok");
  });

  it("parses --plain and --theme without eating the prompt", () => {
    const parsed = parseFlags(["--plain", "--theme", "high-contrast-dark", "hello"]);
    expect(parsed.flags.plain).toBe(true);
    expect(parsed.flags.theme).toBe("high-contrast-dark");
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("loads screenReaderMode, reducedMotion and theme from environment overrides", async () => {
    const saved = {
      DIRGHA_PLAIN: process.env.DIRGHA_PLAIN,
      DIRGHA_REDUCED_MOTION: process.env.DIRGHA_REDUCED_MOTION,
      DIRGHA_THEME: process.env.DIRGHA_THEME,
      TERM: process.env.TERM,
    };
    try {
      process.env.DIRGHA_PLAIN = "1";
      process.env.DIRGHA_REDUCED_MOTION = "1";
      process.env.DIRGHA_THEME = "colorblind-safe";
      process.env.TERM = "xterm-256color";
      const cfg = await loadConfig("/tmp/dirgha-c12-nonexistent-cwd");
      expect(cfg.screenReaderMode).toBe(true);
      expect(cfg.reducedMotion).toBe(true);
      expect(cfg.theme).toBe("colorblind-safe");
      expect(isPlainMode(cfg)).toBe(true);
    } finally {
      for (const key of ["DIRGHA_PLAIN", "DIRGHA_REDUCED_MOTION", "DIRGHA_THEME", "TERM"] as const) {
        const v = saved[key];
        if (v === undefined) delete process.env[key];
        else process.env[key] = v;
      }
    }
  });

  it("documents accessibility flags, themes and environment in --help", () => {
    expect(CLI_HELP).toContain("--plain");
    expect(CLI_HELP).toContain("--theme");
    expect(CLI_HELP).toContain("NO_COLOR");
    expect(CLI_HELP).toContain("TERM=dumb");
    expect(CLI_HELP).toContain("DIRGHA_REDUCED_MOTION");
    expect(CLI_HELP).toContain("Keyboard:");
  });
});

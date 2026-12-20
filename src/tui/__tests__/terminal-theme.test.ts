/**
 * CLI-15 evidence: terminal-derived theme + live reload.
 *
 * Terminal capabilities are injected as plain env objects (no real TTY),
 * and the theme watcher runs against a real temp file with an injected
 * watch factory, so both the derivation and the reload path are
 * deterministic.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createThemeWatcher,
  deriveThemeName,
  detectTerminalCapabilities,
  type WatchFactory,
} from "../terminal-theme.js";
import type { Theme } from "../theme.js";
import { writeEvidence } from "./evidence-helpers.js";

describe("CLI-15 terminal theme evidence", () => {
  it("derives colour depth and light/dark from the terminal environment", () => {
    const matrix = [
      { env: { TERM: "xterm-256color", COLORFGBG: "15;0" }, tty: true, depth: 8, bg: "dark", theme: "dark" },
      { env: { TERM: "xterm-256color", COLORFGBG: "0;15" }, tty: true, depth: 8, bg: "light", theme: "light" },
      // Bright black (8) is a dark grey background, not light.
      { env: { TERM: "xterm-256color", COLORFGBG: "0;8" }, tty: true, depth: 8, bg: "dark", theme: "dark" },
      { env: { TERM: "screen", COLORTERM: "truecolor", COLORFGBG: "0;15" }, tty: true, depth: 24, bg: "light", theme: "light" },
      { env: { TERM: "xterm-color" }, tty: true, depth: 4, bg: "dark", theme: "dark" },
      { env: { TERM: "dumb" }, tty: true, depth: 1, bg: "dark", theme: "none" },
      { env: { TERM: "xterm-256color", NO_COLOR: "1" }, tty: true, depth: 8, bg: "dark", theme: "none" },
      { env: { TERM: "xterm-256color", COLORFGBG: "0;15" }, tty: false, depth: 8, bg: "light", theme: "none" },
      { env: { TERM: "xterm", TERM_BACKGROUND: "light" }, tty: true, depth: 4, bg: "light", theme: "light" },
    ] as const;

    for (const row of matrix) {
      const caps = detectTerminalCapabilities(row.env, { isTTY: row.tty });
      expect(caps.colorDepth, JSON.stringify(row.env)).toBe(row.depth);
      expect(caps.background, JSON.stringify(row.env)).toBe(row.bg);
      expect(deriveThemeName(caps), JSON.stringify(row.env)).toBe(row.theme);
    }

    const noColor = detectTerminalCapabilities({ TERM: "dumb" }, { isTTY: true });
    expect(noColor.noColor).toBe(true);
    expect(noColor.reason).toContain("colour");
    expect(detectTerminalCapabilities({ TERM: "xterm-256color" }, { isTTY: false }).reason).toBe(
      "stdout is not a TTY",
    );

    writeEvidence("cli-15-terminal-theme.json", {
      row: "CLI-15",
      matrix: matrix.map((row) => ({
        env: row.env,
        tty: row.tty,
        caps: detectTerminalCapabilities(row.env, { isTTY: row.tty }),
        theme: deriveThemeName(detectTerminalCapabilities(row.env, { isTTY: row.tty })),
      })),
    });
  });

  it("reloads a theme file on change, ignores duplicates and keeps the old theme on parse errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-theme-evidence-"));
    const path = join(dir, "studio.json");
    writeFileSync(path, JSON.stringify({ accent: "\x1b[35m" }), "utf8");

    const listeners: Array<() => void> = [];
    const closed: number[] = [];
    let watcherId = 0;
    const watchFile: WatchFactory = (_path, listener) => {
      const id = watcherId++;
      listeners.push(listener);
      return {
        close() {
          closed.push(id);
        },
      };
    };

    const changes: Theme[] = [];
    const errors: unknown[] = [];
    const watcher = createThemeWatcher({
      path,
      load: (p) => JSON.parse(readFileSync(p, "utf8")) as Theme,
      onChange: (theme) => changes.push(theme),
      onError: (error) => errors.push(error),
      watchFile,
    });

    try {
      watcher.start();
      expect(listeners).toHaveLength(1);

      listeners[0]!();
      expect(changes).toHaveLength(1);
      expect(changes[0]!.accent).toBe("\x1b[35m");

      // A duplicate filesystem event with unchanged content is collapsed.
      listeners[0]!();
      expect(changes).toHaveLength(1);

      writeFileSync(path, JSON.stringify({ accent: "\x1b[36m" }), "utf8");
      listeners[0]!();
      expect(changes).toHaveLength(2);
      expect(changes[1]!.accent).toBe("\x1b[36m");

      // Malformed JSON: error reported, previous theme kept.
      writeFileSync(path, "{ not json", "utf8");
      listeners[0]!();
      expect(changes).toHaveLength(2);
      expect(errors).toHaveLength(1);

      // Missing file (loader returns undefined): error, no change.
      rmSync(path);
      listeners[0]!();
      expect(changes).toHaveLength(2);
      expect(errors).toHaveLength(2);

      watcher.stop();
      expect(closed).toEqual([0]);

      writeEvidence("cli-15-theme-reload.json", {
        row: "CLI-15",
        events: [
          "start",
          "reload:initial",
          "reload:duplicate",
          "reload:changed",
          "reload:malformed",
          "reload:missing",
          "stop",
        ],
        changes: changes.map((t) => ({ accent: t.accent })),
        errorCount: errors.length,
        closedWatchers: closed,
      });
    } finally {
      watcher.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

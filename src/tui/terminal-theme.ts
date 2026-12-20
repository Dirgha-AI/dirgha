/**
 * Terminal-derived theming and live theme reload.
 *
 * `detectTerminalCapabilities` reads the environment (no terminal I/O)
 * so the colour depth and background can be derived on hosts where we
 * only have env vars - and so tests can inject a fake terminal.
 *
 * `createThemeWatcher` watches a theme file through an injectable watch
 * factory and reloads it through an injectable loader. The default
 * implementations use `node:fs`, but nothing in the logic needs a real
 * filesystem, which keeps the reload path deterministic in tests.
 */

import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { Theme, ThemeName } from "./theme.js";

export interface TerminalCapabilities {
  /** Whether stdout is a terminal (colour only makes sense when it is). */
  tty: boolean;
  /** ANSI colour depth: 1 (mono), 4 (16 colours), 8 (256), 24 (truecolor). */
  colorDepth: 1 | 4 | 8 | 24;
  /** Terminal background, which decides the light/dark palette. */
  background: "dark" | "light";
  /** NO_COLOR / dumb terminal / non-TTY - output must stay plain. */
  noColor: boolean;
  /** Human-readable explanation, useful in `dirgha doctor` style output. */
  reason: string;
}

export interface DetectOptions {
  /** Override the TTY probe (tests). Defaults to `process.stdout.isTTY`. */
  isTTY?: boolean;
}

/**
 * Derive terminal capabilities from the environment. Precedence:
 * explicit no-colour signals > COLORTERM/TERM colour depth; the
 * background comes from COLORFGBG (last field) or TERM_BACKGROUND.
 */
export function detectTerminalCapabilities(
  env: Record<string, string | undefined> = process.env,
  opts: DetectOptions = {},
): TerminalCapabilities {
  const tty = opts.isTTY ?? process.stdout?.isTTY === true;
  const noColor =
    !tty ||
    env["NO_COLOR"] !== undefined ||
    env["FORCE_COLOR"] === "0" ||
    env["TERM"] === "dumb";

  let colorDepth: TerminalCapabilities["colorDepth"] = 1;
  const colorterm = (env["COLORTERM"] ?? "").toLowerCase();
  const term = (env["TERM"] ?? "").toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") colorDepth = 24;
  else if (term.includes("256color") || term.includes("truecolor")) colorDepth = 8;
  else if (term.includes("color") || term.includes("xterm") || term.includes("screen") || term.includes("tmux")) colorDepth = 4;

  let background: TerminalCapabilities["background"] = "dark";
  const declared = (env["TERM_BACKGROUND"] ?? "").toLowerCase();
  if (declared === "light" || declared === "dark") {
    background = declared;
  } else if (env["COLORFGBG"]) {
    const fields = env["COLORFGBG"].split(";");
    const bg = Number.parseInt(fields[fields.length - 1] ?? "", 10);
    // 7 (white) and 9-15 (bright colours) are light backgrounds on the
    // common xterm palettes; 8 is bright black, i.e. dark grey.
    if (Number.isFinite(bg) && (bg === 7 || (bg >= 9 && bg <= 15))) background = "light";
  }

  const reason = noColor
    ? !tty
      ? "stdout is not a TTY"
      : env["NO_COLOR"] !== undefined
        ? "NO_COLOR is set"
        : "terminal does not support colour"
    : `${colorDepth}-bit colour, ${background} background`;

  return { tty, colorDepth, background, noColor, reason };
}

/** Pick the theme name a terminal implies. */
export function deriveThemeName(caps: TerminalCapabilities): ThemeName {
  if (caps.noColor || caps.colorDepth === 1) return "none";
  return caps.background === "light" ? "light" : "dark";
}

export type WatchFactory = (
  path: string,
  listener: () => void,
) => Pick<FSWatcher, "close">;

export interface ThemeWatcherOptions {
  /** Theme file to watch. */
  path: string;
  /** Read + parse the theme. Returning undefined means "not usable yet". */
  load: (path: string) => Theme | undefined;
  /** Called with a new theme after a successful reload. */
  onChange: (theme: Theme, path: string) => void;
  /** Called when a change event arrives but the file cannot be parsed. */
  onError?: (error: unknown, path: string) => void;
  /** Injected for tests; defaults to fs.watch. */
  watchFile?: WatchFactory;
}

export interface ThemeWatcher {
  start(): void;
  stop(): void;
  /** Re-read now; returns the theme when it changed, else undefined. */
  reload(): Theme | undefined;
}

/**
 * Watch a theme file and call `onChange` whenever its parsed content
 * changes. Duplicate filesystem events are collapsed by comparing the
 * serialized theme, so a single write (which often fires two events)
 * yields one callback. A broken/missing file keeps the previous theme.
 */
export function createThemeWatcher(opts: ThemeWatcherOptions): ThemeWatcher {
  const watchFile: WatchFactory =
    opts.watchFile ??
    ((path, listener) => {
      try {
        return watch(path, { persistent: false }, () => listener());
      } catch {
        // The file may not exist yet - watch the directory and filter.
        try {
          return watch(dirname(path), { persistent: false }, (_event, file) => {
            if (!file || file.toString() === basename(path)) listener();
          });
        } catch {
          return { close() {} };
        }
      }
    });

  let watcher: Pick<FSWatcher, "close"> | undefined;
  let currentSerialized: string | undefined;

  const watcherApi: ThemeWatcher = {
    start() {
      if (watcher) return;
      watcher = watchFile(opts.path, () => {
        watcherApi.reload();
      });
    },
    stop() {
      watcher?.close();
      watcher = undefined;
    },
    reload() {
      let next: Theme | undefined;
      try {
        next = opts.load(opts.path);
      } catch (err) {
        opts.onError?.(err, opts.path);
        return undefined;
      }
      if (next === undefined) {
        opts.onError?.(new Error(`theme not readable: ${opts.path}`), opts.path);
        return undefined;
      }
      const serialized = JSON.stringify(next);
      if (serialized === currentSerialized) return undefined;
      currentSerialized = serialized;
      opts.onChange(next, opts.path);
      return next;
    },
  };

  return watcherApi;
}

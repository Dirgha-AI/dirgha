import type { ParseError } from "jsonc-parser";

export const IMPORTED_THEME_TOKEN_NAMES = [
  "--surface-shell",
  "--surface-canvas",
  "--surface-sidebar",
  "--surface-sidebar-strong",
  "--surface-raised",
  "--surface-overlay",
  "--surface-hover",
  "--surface-selected",
  "--surface-user",
  "--surface-code",
  "--surface-inset",
  "--text-primary",
  "--text-secondary",
  "--text-tertiary",
  "--text-inverse",
  "--text-on-accent",
  "--border-subtle",
  "--border-strong",
  "--border-emphasis",
  "--signal",
  "--signal-strong",
  "--signal-soft",
  "--signal-faint",
  "--success",
  "--success-soft",
  "--attention",
  "--attention-soft",
  "--danger",
  "--danger-soft",
  "--shadow-soft",
  "--shadow-float",
  "--shadow-menu",
] as const;

export type ImportedThemeToken = (typeof IMPORTED_THEME_TOKEN_NAMES)[number];
export type ImportedThemeBase = "light" | "dark";
export type ImportedThemeTokens = Record<ImportedThemeToken, string>;

export interface ImportedTheme {
  name: string;
  base: ImportedThemeBase;
  tokens: ImportedThemeTokens;
}

export class ThemeImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThemeImportError";
  }
}

// Mirrors the Dirgha warm :root palette in src/styles/tokens.css.
// tokens.test.ts pins these two copies together, so a drift fails the build.
export const LIGHT_IMPORTED_THEME_BASE: ImportedThemeTokens = {
  "--surface-shell": "#fbf8f1",
  "--surface-canvas": "#fbf8f1",
  "--surface-sidebar": "#f4efe4",
  "--surface-sidebar-strong": "#ebe3d4",
  "--surface-raised": "#fffdf8",
  "--surface-overlay": "rgb(251 248 241 / 94%)",
  "--surface-hover": "#ebe3d4",
  "--surface-selected": "#e2d8c6",
  "--surface-user": "#f4efe4",
  "--surface-code": "#f4efe4",
  "--surface-inset": "#fffdf8",
  "--text-primary": "#191612",
  "--text-secondary": "#433c34",
  "--text-tertiary": "#5a5147",
  "--text-inverse": "#ffffff",
  "--text-on-accent": "#ffffff",
  "--border-subtle": "#e8dfd0",
  "--border-strong": "#d8cdbc",
  "--border-emphasis": "#a99e8c",
  "--signal": "#963d2b",
  "--signal-strong": "#7c3021",
  "--signal-soft": "rgb(150 61 43 / 12%)",
  "--signal-faint": "rgb(150 61 43 / 6%)",
  "--success": "#1f6b43",
  "--success-soft": "#e4efe6",
  "--attention": "#7f4e0c",
  "--attention-soft": "#f7ecd6",
  "--danger": "#9a3b2b",
  "--danger-soft": "#f6e3dd",
  "--shadow-soft":
    "0 1px 2px rgb(60 46 33 / 10%), 0 1px 3px 1px rgb(60 46 33 / 6%)",
  "--shadow-float":
    "0 4px 8px 3px rgb(60 46 33 / 8%), 0 1px 3px rgb(60 46 33 / 12%)",
  "--shadow-menu":
    "0 8px 24px rgb(60 46 33 / 14%), 0 2px 6px rgb(60 46 33 / 10%)",
};

export const DARK_IMPORTED_THEME_BASE: ImportedThemeTokens = {
  "--surface-shell": "#191612",
  "--surface-canvas": "#191612",
  "--surface-sidebar": "#231f1a",
  "--surface-sidebar-strong": "#2c2721",
  "--surface-raised": "#2c2721",
  "--surface-overlay": "rgb(25 22 18 / 94%)",
  "--surface-hover": "#322c25",
  "--surface-selected": "#3b342b",
  "--surface-user": "#231f1a",
  "--surface-code": "#1b1712",
  "--surface-inset": "#231f1a",
  "--text-primary": "#f4efe4",
  "--text-secondary": "#d6cdbf",
  "--text-tertiary": "#b9ae9d",
  "--text-inverse": "#191612",
  "--text-on-accent": "#2a140d",
  "--border-subtle": "#332d26",
  "--border-strong": "#4a4136",
  "--border-emphasis": "#8c7f6c",
  "--signal": "#efb39c",
  "--signal-strong": "#f7cbb9",
  "--signal-soft": "rgb(239 179 156 / 16%)",
  "--signal-faint": "rgb(239 179 156 / 8%)",
  "--success": "#8fcf9f",
  "--success-soft": "rgb(143 207 159 / 14%)",
  "--attention": "#e8c07a",
  "--attention-soft": "rgb(232 192 122 / 14%)",
  "--danger": "#f0a79c",
  "--danger-soft": "rgb(240 167 156 / 14%)",
  "--shadow-soft":
    "0 1px 2px rgb(0 0 0 / 30%), 0 1px 3px 1px rgb(0 0 0 / 18%)",
  "--shadow-float":
    "0 4px 8px 3px rgb(0 0 0 / 24%), 0 1px 3px rgb(0 0 0 / 32%)",
  "--shadow-menu":
    "0 8px 24px rgb(0 0 0 / 38%), 0 2px 6px rgb(0 0 0 / 28%)",
};

const DIRECT_MAPPINGS: Partial<
  Record<ImportedThemeToken, readonly string[]>
> = {
  "--surface-shell": ["activityBar.background", "sideBar.background"],
  "--surface-canvas": ["editor.background"],
  "--surface-sidebar": ["sideBar.background"],
  "--surface-sidebar-strong": [
    "sideBarSectionHeader.background",
    "activityBar.background",
  ],
  "--surface-raised": ["editorWidget.background", "panel.background"],
  "--surface-overlay": ["editorWidget.background", "quickInput.background"],
  "--surface-hover": ["list.hoverBackground"],
  "--surface-selected": [
    "list.activeSelectionBackground",
    "list.inactiveSelectionBackground",
  ],
  "--surface-user": [
    "list.inactiveSelectionBackground",
    "editor.selectionBackground",
  ],
  "--surface-code": ["textCodeBlock.background", "editor.background"],
  "--surface-inset": ["input.background"],
  "--text-primary": ["foreground", "editor.foreground"],
  "--text-secondary": ["descriptionForeground"],
  "--text-tertiary": ["disabledForeground"],
  "--text-inverse": ["button.foreground", "activityBar.foreground"],
  "--text-on-accent": ["button.foreground"],
  "--border-subtle": ["widget.border", "panel.border"],
  "--border-strong": ["panel.border", "contrastBorder"],
  "--border-emphasis": ["contrastBorder", "focusBorder"],
  "--signal": ["focusBorder", "button.background"],
  "--signal-strong": ["button.hoverBackground", "focusBorder"],
  "--success": [
    "testing.iconPassed",
    "gitDecoration.addedResourceForeground",
  ],
  "--attention": ["editorWarning.foreground", "list.warningForeground"],
  "--danger": ["errorForeground", "editorError.foreground"],
};

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export async function parseVsCodeTheme(
  source: string,
  sourceLabel: string,
): Promise<ImportedTheme> {
  // jsonc-parser is only needed when a user actually imports a theme file, so
  // it stays out of the eager startup chunk and loads on demand. Same parser,
  // same error codes and messages — only the timing is deferred.
  const { parse, printParseErrorCode } = await import("jsonc-parser");
  const errors: ParseError[] = [];
  const decoded = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (errors.length) {
    throw new ThemeImportError(
      `Invalid JSONC: ${printParseErrorCode(errors[0].error)}`,
    );
  }
  if (!isRecord(decoded)) {
    throw new ThemeImportError("The theme file must contain a JSON object.");
  }
  if ("include" in decoded) {
    throw new ThemeImportError(
      "Theme include chains are not supported yet; import one standalone color-theme file.",
    );
  }
  if (!isRecord(decoded.colors)) {
    throw new ThemeImportError("The theme file must define a colors object.");
  }

  const colors: Record<string, string> = {};
  for (const [name, value] of Object.entries(decoded.colors)) {
    if (typeof value !== "string" || !HEX_COLOR.test(value.trim())) {
      throw new ThemeImportError(
        `Invalid color for ${name}; VS Code theme colors must use hexadecimal notation.`,
      );
    }
    colors[name] = normalizeHex(value.trim());
  }

  const base = inferThemeBase(decoded, colors);
  const tokens: ImportedThemeTokens = {
    ...(base === "dark" ? DARK_IMPORTED_THEME_BASE : LIGHT_IMPORTED_THEME_BASE),
  };
  for (const token of IMPORTED_THEME_TOKEN_NAMES) {
    const mapped = firstColor(colors, DIRECT_MAPPINGS[token] ?? []);
    if (mapped) tokens[token] = mapped;
  }

  const signal = firstColor(colors, ["focusBorder", "button.background"]);
  if (signal) {
    tokens["--signal-soft"] = withAlpha(signal, 0.16);
    tokens["--signal-faint"] = withAlpha(signal, 0.08);
  }
  const success = firstColor(colors, [
    "testing.iconPassed",
    "gitDecoration.addedResourceForeground",
  ]);
  if (success) tokens["--success-soft"] = withAlpha(success, 0.16);
  const attention = firstColor(colors, [
    "editorWarning.foreground",
    "list.warningForeground",
  ]);
  if (attention) tokens["--attention-soft"] = withAlpha(attention, 0.15);
  const danger = firstColor(colors, [
    "errorForeground",
    "editorError.foreground",
  ]);
  if (danger) tokens["--danger-soft"] = withAlpha(danger, 0.15);
  const shadow = colors["widget.shadow"];
  if (shadow) {
    tokens["--shadow-soft"] = `0 1px 2px ${withAlpha(shadow, 0.16)}`;
    tokens["--shadow-float"] =
      `0 18px 48px ${withAlpha(shadow, 0.32)}, ` +
      `0 3px 10px ${withAlpha(shadow, 0.22)}`;
    tokens["--shadow-menu"] =
      `0 18px 42px ${withAlpha(shadow, 0.42)}, ` +
      `0 3px 10px ${withAlpha(shadow, 0.26)}`;
  }

  return {
    name: themeName(decoded.name, sourceLabel),
    base,
    tokens,
  };
}

export function sanitizeImportedTheme(value: unknown): ImportedTheme | null {
  if (!isRecord(value) || !isRecord(value.tokens)) return null;
  const base = value.base === "dark" ? "dark" : value.base === "light" ? "light" : null;
  if (!base) return null;
  const name = typeof value.name === "string" ? value.name.trim().slice(0, 120) : "";
  if (!name) return null;
  const tokens: ImportedThemeTokens = {
    ...(base === "dark" ? DARK_IMPORTED_THEME_BASE : LIGHT_IMPORTED_THEME_BASE),
  };
  for (const token of IMPORTED_THEME_TOKEN_NAMES) {
    const candidate = value.tokens[token];
    if (typeof candidate === "string" && safeStoredValue(candidate)) {
      tokens[token] = candidate.trim();
    }
  }
  return { name, base, tokens };
}

export function applyImportedTheme(
  theme: ImportedTheme | null,
  root: HTMLElement,
): void {
  for (const token of IMPORTED_THEME_TOKEN_NAMES) {
    root.style.removeProperty(token);
  }
  root.style.removeProperty("--imported-color-scheme");
  if (!theme) return;
  root.style.setProperty("--imported-color-scheme", theme.base);
  for (const token of IMPORTED_THEME_TOKEN_NAMES) {
    root.style.setProperty(token, theme.tokens[token]);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstColor(
  colors: Record<string, string>,
  names: readonly string[],
): string | null {
  for (const name of names) {
    if (colors[name]) return colors[name];
  }
  return null;
}

function normalizeHex(value: string): string {
  const raw = value.slice(1).toLowerCase();
  if (raw.length === 3 || raw.length === 4) {
    return `#${[...raw].map((part) => `${part}${part}`).join("")}`;
  }
  return `#${raw}`;
}

function withAlpha(value: string, opacity: number): string {
  const normalized = normalizeHex(value);
  const rgb = normalized.slice(0, 7);
  const sourceAlpha = normalized.length === 9 ? parseInt(normalized.slice(7), 16) / 255 : 1;
  const alpha = Math.round(255 * sourceAlpha * opacity)
    .toString(16)
    .padStart(2, "0");
  return `${rgb}${alpha}`;
}

function inferThemeBase(
  decoded: Record<string, unknown>,
  colors: Record<string, string>,
): ImportedThemeBase {
  const declared = String(decoded.type ?? decoded.uiTheme ?? "").toLowerCase();
  if (declared.includes("dark")) return "dark";
  if (declared.includes("light")) return "light";
  const background = colors["editor.background"];
  if (!background) return "light";
  const rgb = background
    .slice(1, 7)
    .match(/.{2}/g)
    ?.map((part) => parseInt(part, 16) / 255);
  if (!rgb || rgb.length !== 3) return "light";
  const luminance = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
  return luminance < 0.5 ? "dark" : "light";
}

function themeName(value: unknown, sourceLabel: string): string {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
  const fallback = sourceLabel
    .replace(/\.(?:jsonc?|code-workspace)$/i, "")
    .replace(/[-_]?color[-_]?theme$/i, "")
    .trim();
  return (fallback || "Imported theme").slice(0, 120);
}

function safeStoredValue(value: string): boolean {
  const clean = value.trim().toLowerCase();
  return (
    clean.length > 0 &&
    clean.length <= 240 &&
    !/[;{}]/.test(clean) &&
    !clean.includes("url(") &&
    !clean.includes("var(")
  );
}

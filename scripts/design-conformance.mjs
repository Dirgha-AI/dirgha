#!/usr/bin/env node
/**
 * Dirgha Design conformance gate (UN8).
 *
 * Checks, offline and dependency-free:
 *   1. design/tokens.json carries the shared semantic token set.
 *   2. Every generated artifact matches design/tokens.json (drift gate).
 *   3. Key foreground/background pairs clear WCAG AA (4.5:1 text, 3:1 UI).
 *   4. Desktop and CLI source surfaces use tokens instead of raw colours;
 *      documented exceptions cover legacy catalogues and canvas-only APIs.
 *
 * Usage:
 *   node scripts/design-conformance.mjs          # check
 *   node scripts/design-conformance.mjs --check  # check (explicit)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildOutputs, root, tokensPath } from "./build-design-tokens.mjs";

export const DOCUMENTED_EXCEPTIONS = [
  {
    path: "desktop/src/features/workbench/TerminalPanel.tsx",
    reason:
      "xterm paints a canvas and takes literal JS colours; tokens.test.ts pins them to the --*-terminal tokens",
  },
  {
    path: "src/tui/theme.ts",
    reason:
      "legacy named theme catalogue predating the shared tokens; mono-dark/mono-light come from generated tokens",
  },
  {
    path: "src/tui/ink/components/Logo.tsx",
    reason: "per-theme logo gradient catalogue; generated mono palettes supply their own gradient",
  },
  {
    path: "src/tui/ink/components/ToolBox.tsx",
    reason: "legacy fallback hex for named themes that omit semantic palette colours",
  },
  {
    path: "src/tui/ink/components/ToolGroup.tsx",
    reason: "legacy diff fallback hex predating the shared token set",
  },
  {
    path: "desktop/src/screenshot/sceneData.ts",
    reason:
      "screenshot scene fixture injects a static demo artifact as literal HTML for capture; not product UI, and the scene test pins its content",
  },
];

const REQUIRED_PALETTE_KEYS = [
  "colorScheme",
  "color",
  "background",
  "surface",
  "text",
  "border",
  "status",
  "focus",
  "elevation",
];

const TEXT_TOKENS = ["primary", "secondary", "tertiary", "signal", "success", "attention", "danger"];
const SURFACE_TOKENS = [
  "shell",
  "canvas",
  "sidebar",
  "sidebarStrong",
  "raised",
  "hover",
  "selected",
  "inset",
];
const UI_SURFACE_TOKENS = ["shell", "canvas", "sidebar", "raised", "hover", "selected", "inset"];
const STATUS_TOKENS = ["signal", "success", "attention", "danger"];

function paletteColor(palette, token) {
  if (token in palette.text) return palette.text[token];
  if (token in palette.status) return palette.status[token];
  return undefined;
}

export function validateTokens(tokens) {
  const errors = [];
  const need = (condition, message) => {
    if (!condition) errors.push(message);
  };

  need(tokens && typeof tokens === "object", "design/tokens.json must be an object");
  need(tokens?.color && typeof tokens.color === "object", "missing top-level color palette");
  need(tokens?.cli?.["mono-dark"] && tokens?.cli?.["mono-light"], "missing cli.mono-dark / cli.mono-light");

  const typography = tokens?.typography;
  for (const key of [
    "fontUi",
    "fontMono",
    "fontSizeBase",
    "fontDisplay",
    "fontUiStack",
    "fontMonoStack",
    "typeScale",
    "weights",
    "tracking",
  ]) {
    need(typography?.[key] !== undefined, `missing typography.${key}`);
  }
  need(Object.keys(tokens?.spacing ?? {}).length > 0, "missing spacing scale");
  need(Object.keys(tokens?.radius ?? {}).length > 0, "missing radius scale");
  need(Object.keys(tokens?.motion ?? {}).length > 0, "missing motion scale");
  for (const key of ["ringWidth", "ringOffset", "ringStyle"]) {
    need(tokens?.focus?.[key] !== undefined, `missing focus.${key}`);
  }
  need(tokens?.layout?.hairline !== undefined, "missing layout.hairline");

  const colors = tokens?.semantic?.color;
  need(colors && typeof colors === "object", "missing semantic.color");
  for (const name of ["light", "dark"]) {
    need(colors?.[name], `missing semantic.color.${name}`);
  }
  const palettes = Object.entries(colors ?? {});
  for (const [name, palette] of palettes) {
    for (const key of REQUIRED_PALETTE_KEYS) {
      need(palette?.[key] !== undefined, `semantic.color.${name} missing ${key}`);
    }
    for (const key of ["surface", "text", "border", "status", "focus", "elevation"]) {
      need(
        palette?.[key] && typeof palette[key] === "object" && Object.keys(palette[key]).length > 0,
        `semantic.color.${name}.${key} must be a non-empty object`,
      );
    }
    for (const status of STATUS_TOKENS) {
      need(palette?.status?.[status] !== undefined, `semantic.color.${name}.status.${status} missing`);
    }
    need(
      palette?.focus?.ring === palette?.status?.signal,
      `semantic.color.${name}.focus.ring must match status.signal`,
    );
  }
  const terminal = tokens?.semantic?.terminal;
  for (const key of ["surface", "surfaceRaised", "border", "text", "textDim"]) {
    need(terminal?.[key] !== undefined, `missing semantic.terminal.${key}`);
  }
  return errors;
}

function hexToRgb(hex) {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) return null;
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function channel(value) {
  const scaled = value / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance([red, green, blue]) {
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

export function contrastRatio(foregroundHex, backgroundHex) {
  const foreground = hexToRgb(foregroundHex);
  const background = hexToRgb(backgroundHex);
  if (!foreground || !background) return null;
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

export function contrastChecks(tokens) {
  const failures = [];
  let checks = 0;
  const check = (label, foreground, background, minimum) => {
    const ratio = contrastRatio(foreground, background);
    if (ratio === null) return;
    checks += 1;
    if (ratio < minimum) {
      failures.push(`${label} = ${ratio.toFixed(2)}:1 (needs ${minimum}:1)`);
    }
  };

  for (const [name, palette] of Object.entries(tokens?.semantic?.color ?? {})) {
    for (const textToken of TEXT_TOKENS) {
      const foreground = paletteColor(palette, textToken);
      if (!foreground) continue;
      for (const surfaceToken of SURFACE_TOKENS) {
        check(
          `${name}: text.${textToken} on surface.${surfaceToken}`,
          foreground,
          palette.surface[surfaceToken],
          4.5,
        );
      }
    }
    check(
      `${name}: text.onAccent on status.signal`,
      palette.text.onAccent,
      palette.status.signal,
      4.5,
    );
    for (const surfaceToken of UI_SURFACE_TOKENS) {
      check(
        `${name}: focus.ring on surface.${surfaceToken}`,
        palette.focus.ring,
        palette.surface[surfaceToken],
        3,
      );
    }
    for (const statusToken of STATUS_TOKENS) {
      for (const surfaceToken of ["shell", "raised"]) {
        check(
          `${name}: status.${statusToken} on surface.${surfaceToken}`,
          palette.status[statusToken],
          palette.surface[surfaceToken],
          3,
        );
      }
    }
  }

  for (const name of ["mono-dark", "mono-light"]) {
    const palette = tokens?.cli?.[name];
    if (!palette) continue;
    const background = palette.background.primary;
    for (const [label, color] of [
      ["text.primary", palette.text.primary],
      ["text.secondary", palette.text.secondary],
      ["text.accent", palette.text.accent],
      ["status.success", palette.status.success],
      ["status.warning", palette.status.warning],
      ["status.error", palette.status.error],
    ]) {
      check(`cli ${name}: ${label} on background.primary`, color, background, 4.5);
    }
    check(`cli ${name}: ui.focus on background.primary`, palette.ui.focus, background, 3);
  }
  return { checks, failures };
}

const COLOR_PROPERTIES = new Set([
  "accent-color",
  "background",
  "background-color",
  "border",
  "border-bottom",
  "border-bottom-color",
  "border-color",
  "border-left",
  "border-left-color",
  "border-right",
  "border-right-color",
  "border-top",
  "border-top-color",
  "box-shadow",
  "caret-color",
  "color",
  "fill",
  "outline",
  "outline-color",
  "stroke",
  "text-decoration-color",
]);

const NON_COLOR_WORDS = new Set([
  "auto",
  "at",
  "bottom",
  "calc",
  "center",
  "circle",
  "closest-side",
  "ellipse",
  "farthest-corner",
  "clamp",
  "color-mix",
  "conic-gradient",
  "currentcolor",
  "dashed",
  "dotted",
  "double",
  "groove",
  "hidden",
  "important",
  "in",
  "inherit",
  "initial",
  "inset",
  "invert",
  "linear-gradient",
  "max",
  "medium",
  "min",
  "none",
  "left",
  "outset",
  "radial-gradient",
  "repeating-linear-gradient",
  "repeating-radial-gradient",
  "ridge",
  "solid",
  "right",
  "srgb",
  "thick",
  "thin",
  "to",
  "top",
  "transparent",
  "unset",
  "var",
]);

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function cssRawColorViolations(css) {
  const stripped = stripCssComments(css).replace(/url\((["']?)data:[^)]*\1\)/gi, "url()");
  const violations = [];
  for (const [, property, value] of stripped.matchAll(/([\w-]+)\s*:\s*([^;{}]+);/g)) {
    if (!COLOR_PROPERTIES.has(property)) continue;
    if (property.startsWith("--")) continue;
    const declaration = value.replace(/!important\b/gi, "").trim();
    const withoutTokens = declaration
      .replace(/var\(--[\w-]+\)/g, "")
      .replace(/[-+]?(?:\d*\.)?\d+(?:[a-z%]+)?/gi, "");
    const unknownWords = (withoutTokens.match(/[a-z-]+/gi) ?? []).filter(
      (word) => !NON_COLOR_WORDS.has(word.toLowerCase()),
    );
    if (/#[\da-f]{3,8}\b/i.test(declaration) || unknownWords.length > 0) {
      violations.push(`${property}: ${declaration}`);
    }
  }
  return violations;
}

function codeRawColorViolations(source) {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const violations = [];
  const lines = stripped.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (
      /(["'`])#[0-9a-fA-F]{3,8}\1/.test(line) ||
      /#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b/.test(line) ||
      /\b(?:rgba?|hsla?)\(\s*\d/.test(line)
    ) {
      violations.push(`line ${index + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
  return violations;
}

function walk(dir, extensions) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      results.push(...walk(full, extensions));
    } else if (extensions.some((extension) => entry.name.endsWith(extension))) {
      results.push(full);
    }
  }
  return results;
}

export function scanSources(repoRoot = root) {
  const exceptions = new Map(DOCUMENTED_EXCEPTIONS.map((item) => [item.path, item.reason]));
  const violations = [];
  const files = [
    ...walk(path.join(repoRoot, "desktop", "src"), [".css", ".ts", ".tsx"]),
    ...walk(path.join(repoRoot, "src", "tui"), [".ts", ".tsx"]),
  ];

  let scanned = 0;
  let exempt = 0;
  for (const file of files) {
    const relative = path.relative(repoRoot, file).split(path.sep).join("/");
    if (
      relative.endsWith(".test.ts") ||
      relative.endsWith(".test.tsx") ||
      relative === "desktop/src/styles/generated-tokens.css" ||
      relative === "src/tui/mono-theme.generated.ts" ||
      relative === "desktop/src/app/importedTheme.ts"
    ) {
      continue;
    }
    if (exceptions.has(relative)) {
      exempt += 1;
      continue;
    }
    scanned += 1;
    const source = fs.readFileSync(file, "utf8");
    const found = relative.endsWith(".css")
      ? cssRawColorViolations(source)
      : codeRawColorViolations(source);
    for (const violation of found) violations.push(`${relative}: ${violation}`);
  }
  return { scanned, exempt, violations };
}

export function driftViolations() {
  const violations = [];
  for (const output of buildOutputs()) {
    const existing = fs.existsSync(output.path) ? fs.readFileSync(output.path, "utf8") : "";
    if (existing !== output.content) {
      violations.push(
        `${path.relative(root, output.path)} is stale (run node scripts/build-design-tokens.mjs)`,
      );
    }
  }
  return violations;
}

export function runConformance() {
  const tokens = JSON.parse(fs.readFileSync(tokensPath, "utf8"));
  const tokenErrors = validateTokens(tokens);
  const drift = driftViolations();
  const contrast = contrastChecks(tokens);
  const scan = scanSources(root);
  return {
    ok:
      tokenErrors.length === 0 &&
      drift.length === 0 &&
      contrast.failures.length === 0 &&
      scan.violations.length === 0,
    tokenErrors,
    drift,
    contrast,
    scan,
    palettes: Object.keys(tokens?.semantic?.color ?? {}).length,
  };
}

function main() {
  const result = runConformance();
  const errors = [
    ...result.tokenErrors,
    ...result.drift,
    ...result.contrast.failures,
    ...result.scan.violations,
  ];
  if (!result.ok) {
    for (const error of errors) console.error(`design conformance: ${error}`);
    console.error(`design conformance failed (${errors.length} violation(s))`);
    process.exit(1);
  }
  console.log(
    `design conformance ok: ${result.palettes} palettes, ${result.contrast.checks} contrast pairs, ` +
      `${result.scan.scanned} source files scanned (${result.scan.exempt} documented exceptions)`,
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}

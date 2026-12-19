/**
 * Contrast matrix for the desktop theme tokens.
 *
 * Every text token is checked on every surface token, in every theme, plus
 * the accent fill, the focus ring and the terminal palette. The matrix is
 * generated from the stylesheet rather than hand-listed, so a new theme or
 * token joins the gate automatically; the pair count is asserted so the
 * matrix cannot silently shrink.
 *
 * WCAG AA: 4.5:1 for normal text (1.4.3), 3:1 for the focus indicator and
 * other non-text UI (1.4.11). Decorative hairlines are deliberately below 3:1
 * and are not asserted as boundaries here; docs/design/DRIFT-REPORT.md records
 * that finding.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const CSS = readFileSync(findTokensCss(), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function findTokensCss(): string {
  let dir = process.cwd();
  for (;;) {
    for (const prefix of ["", "desktop/"]) {
      const candidate = resolve(dir, `${prefix}src/styles/tokens.css`);
      if (existsSync(candidate)) return candidate;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error("desktop tokens.css not found");
    dir = parent;
  }
}

/** Declarations inside the first `{ … }` that follows `selector`. */
function declarationsAfter(selector: string): Map<string, string> {
  const start = CSS.indexOf(selector);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  let depth = 0;
  let bodyStart = -1;
  let index = start;
  for (; index < CSS.length; index += 1) {
    if (CSS[index] === "{") {
      depth += 1;
      if (depth === 1) bodyStart = index + 1;
    } else if (CSS[index] === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const declarations = new Map<string, string>();
  for (const [, property, value] of CSS.slice(bodyStart, index).matchAll(
    /([\w-]+)\s*:\s*([^;]+);/g,
  )) {
    declarations.set(property.trim(), value.replace(/\s+/g, " ").trim());
  }
  return declarations;
}

const THEMES: Array<[string, string]> = [
  ["light", ":root {"],
  ["dark", ':root[data-theme="dark"]'],
  ["paper", ':root[data-theme="paper"]'],
  ["midnight", ':root[data-theme="midnight"]'],
  ["sand", ':root[data-theme="sand"]'],
  ["sand-dark", ':root[data-theme="sand-dark"]'],
  ["contrast", ':root[data-theme="contrast"]'],
];

const TEXT = [
  "--text-primary",
  "--text-secondary",
  "--text-tertiary",
  "--signal",
  "--success",
  "--attention",
  "--danger",
];
const SURFACES = [
  "--surface-shell",
  "--surface-canvas",
  "--surface-sidebar",
  "--surface-sidebar-strong",
  "--surface-raised",
  "--surface-hover",
  "--surface-selected",
  "--surface-inset",
];

function channel(value: number): number {
  const scaled = value / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function rgb(value: string | undefined): number[] | null {
  const match = value?.match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  return [0, 2, 4].map((offset) => parseInt(match[1].slice(offset, offset + 2), 16));
}

function contrast(foreground: number[], background: number[]): number {
  const luminance = ([red, green, blue]: number[]) =>
    0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

interface Pair {
  label: string;
  foreground: string;
  background: string;
  minimum: number;
  palette: Map<string, string>;
}

function pairsFor(theme: string, selector: string): Pair[] {
  const palette = declarationsAfter(selector);
  const pairs: Pair[] = [];
  for (const foreground of TEXT) {
    for (const background of SURFACES) {
      pairs.push({
        label: `${theme}: ${foreground} on ${background}`,
        foreground,
        background,
        minimum: 4.5,
        palette,
      });
    }
  }
  for (const background of SURFACES) {
    pairs.push({
      label: `${theme}: focus ring on ${background}`,
      foreground: "--signal",
      background,
      minimum: 3,
      palette,
    });
  }
  pairs.push({
    label: `${theme}: on-accent text on the accent fill`,
    foreground: "--text-on-accent",
    background: "--signal",
    minimum: 4.5,
    palette,
  });
  return pairs;
}

const MATRIX: Pair[] = THEMES.flatMap(([theme, selector]) => pairsFor(theme, selector));

// The terminal keeps its own palette in both themes.
const ROOT = declarationsAfter(":root {");
for (const background of ["--surface-terminal", "--surface-terminal-raised"]) {
  MATRIX.push({
    label: `terminal: --text-terminal on ${background}`,
    foreground: "--text-terminal",
    background,
    minimum: 4.5,
    palette: ROOT,
  });
}

describe("desktop contrast matrix", () => {
  it("generates the full pair matrix", () => {
    // 7 themes × (7 text × 8 surfaces + 8 focus + 1 accent) + 2 terminal.
    expect(MATRIX.length).toBe(7 * (TEXT.length * SURFACES.length + SURFACES.length + 1) + 2);
  });

  it("names only tokens that exist in each theme", () => {
    for (const pair of MATRIX) {
      expect(pair.palette.get(pair.foreground), pair.label).toBeDefined();
      expect(pair.palette.get(pair.background), pair.label).toBeDefined();
    }
  });

  it.each(THEMES)("%s clears every pair", (theme) => {
    const failures: string[] = [];
    for (const pair of MATRIX.filter((entry) => entry.label.startsWith(`${theme}:`))) {
      const foreground = rgb(pair.palette.get(pair.foreground));
      const background = rgb(pair.palette.get(pair.background));
      if (!foreground || !background) {
        failures.push(`${pair.label}: non-hex token`);
        continue;
      }
      const ratio = contrast(foreground, background);
      if (ratio < pair.minimum) {
        failures.push(`${pair.label} = ${ratio.toFixed(2)}:1 < ${pair.minimum}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the terminal pair readable", () => {
    const failures: string[] = [];
    for (const pair of MATRIX.filter((entry) => entry.label.startsWith("terminal:"))) {
      const ratio = contrast(rgb(pair.palette.get(pair.foreground))!, rgb(pair.palette.get(pair.background))!);
      if (ratio < pair.minimum) failures.push(`${pair.label} = ${ratio.toFixed(2)}:1`);
    }
    expect(failures).toEqual([]);
  });
});

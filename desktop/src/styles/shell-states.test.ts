import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// Vitest may run from the repository root or from desktop/; jsdom leaves
// import.meta.url as a non-file URL, so locate the project from the cwd.
function projectFile(relative: string): string {
  let dir = process.cwd();
  for (;;) {
    for (const prefix of ["", "desktop/"]) {
      const candidate = resolve(dir, prefix + relative);
      if (existsSync(candidate)) return candidate;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error(`${relative} not found`);
    dir = parent;
  }
}

function readCss(relative: string): string {
  return readFileSync(projectFile(relative), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
}

/** Declarations for every selector, including each member of a selector list. */
function parseRules(css: string): Map<string, Map<string, string>> {
  const rules = new Map<string, Map<string, string>>();
  for (const [, selectorList, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = new Map<string, string>();
    for (const [, property, value] of body.matchAll(
      /([\w-]+)\s*:\s*([^;]+);/g,
    )) {
      declarations.set(property.trim(), value.replace(/\s+/g, " ").trim());
    }
    for (const selector of selectorList.split(",").map((item) => item.trim())) {
      // Keep the base rule: a later reduced-motion override must not hide the
      // state treatment this contract is checking.
      if (!rules.has(selector)) rules.set(selector, declarations);
    }
  }
  return rules;
}

function rule(
  rules: Map<string, Map<string, string>>,
  selector: string,
): Map<string, string> {
  const declarations = rules.get(selector);
  if (!declarations) throw new Error(`Missing CSS rule: ${selector}`);
  return declarations;
}

const COLOR_PROPERTIES = new Set([
  "accent-color",
  "background",
  "background-color",
  "border",
  "border-bottom",
  "border-color",
  "border-left",
  "border-right",
  "border-top",
  "box-shadow",
  "caret-color",
  "color",
  "fill",
  "outline",
  "outline-color",
  "stroke",
  "text-decoration-color",
]);

// Words that can legitimately appear in a token-driven color declaration.
// Any other word (red, rgb, white, and so on) is a hardcoded color.
const NON_COLOR_WORDS = new Set([
  "auto",
  "color-mix",
  "currentcolor",
  "dashed",
  "dotted",
  "double",
  "groove",
  "hidden",
  "in",
  "inherit",
  "initial",
  "inset",
  "invert",
  "medium",
  "none",
  "outset",
  "ridge",
  "solid",
  "srgb",
  "thick",
  "thin",
  "transparent",
  "unset",
]);

function hardcodedColors(css: string): string[] {
  const violations: string[] = [];
  for (const [, property, value] of css.matchAll(
    /([\w-]+)\s*:\s*([^;{}]+);/g,
  )) {
    if (!COLOR_PROPERTIES.has(property)) continue;
    const declaration = value.trim();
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

interface StylesheetContract {
  rules: Map<string, Map<string, string>>;
  controls: string[];
  busy: Array<{ selector: string; property: string; value: string }>;
}

const stylesheets: Record<string, StylesheetContract> = {
  "TabStrip.module.css": {
    rules: parseRules(
      readCss("src/features/shell/TabStrip.module.css"),
    ),
    controls: [".tab", ".newTab"],
    busy: [
      {
        selector: '.strip[aria-busy="true"]',
        property: "cursor",
        value: "progress",
      },
      {
        selector: '.strip[aria-busy="true"] .tab',
        property: "color",
        value: "var(--text-tertiary)",
      },
      {
        selector: '.strip[aria-busy="true"] .newTab',
        property: "color",
        value: "var(--text-tertiary)",
      },
    ],
  },
  "PaneControls.module.css": {
    rules: parseRules(
      readCss("src/features/shell/PaneControls.module.css"),
    ),
    controls: [".controls button"],
    busy: [],
  },
  "StatusBar.module.css": {
    rules: parseRules(
      readCss("src/features/shell/StatusBar.module.css"),
    ),
    controls: [],
    busy: [
      {
        selector: '.bar[aria-busy="true"] .activity',
        property: "color",
        value: "var(--signal)",
      },
      {
        selector: '.bar[aria-busy="true"] .dot[data-phase="starting"]',
        property: "background",
        value: "var(--signal)",
      },
      {
        selector: '.bar[aria-busy="true"] .dot[data-phase="starting"]',
        property: "animation",
        value: "status-dot-pulse 1.8s ease-in-out infinite",
      },
      {
        selector: '.bar[aria-busy="true"] .dot[data-phase="stopping"]',
        property: "background",
        value: "var(--signal)",
      },
      {
        selector: '.bar[aria-busy="true"] .dot[data-phase="stopping"]',
        property: "animation",
        value: "status-dot-pulse 1.8s ease-in-out infinite",
      },
    ],
  },
};

const REQUIRED_TOKENS = [
  "--surface-hover",
  "--surface-selected",
  "--border-subtle",
  "--border-strong",
  "--signal",
  "--text-primary",
  "--text-secondary",
  "--text-tertiary",
];

describe("shell state token contract", () => {
  const tokenCss = readCss("src/styles/generated-tokens.css");
  const declaredTokens = new Set(
    [...tokenCss.matchAll(/(--[\w-]+)\s*:/g)].map(([, token]) => token),
  );

  it.each(REQUIRED_TOKENS)("declares the semantic token %s", (token) => {
    expect(declaredTokens.has(token)).toBe(true);
  });

  for (const [file, stylesheet] of Object.entries(stylesheets)) {
    describe(file, () => {
      it.each(stylesheet.controls)(
        "%s has a token-driven keyboard focus outline",
        (control) => {
          const focus = rule(stylesheet.rules, `${control}:focus-visible`);
          expect(focus.get("outline")).toBe("2px solid var(--signal)");
          expect(focus.get("outline-offset")).toBe("-2px");
        },
      );

      it.each(stylesheet.controls)(
        "%s has a hover state that excludes disabled controls",
        (control) => {
          const hover = rule(
            stylesheet.rules,
            `${control}:hover:not(:disabled)`,
          );
          expect(hover.get("background")).toBe("var(--surface-hover)");
          expect(hover.get("color")).toBe("var(--text-primary)");
        },
      );

      it.each(stylesheet.controls)(
        "%s has an explicitly non-clickable disabled state",
        (control) => {
          const disabled = rule(stylesheet.rules, `${control}:disabled`);
          expect(disabled.get("cursor")).toBe("not-allowed");
          expect(disabled.get("opacity")).toBe("0.46");
        },
      );

      it.each(stylesheet.busy)(
        "$selector exposes its busy treatment through $property",
        ({ selector, property, value }) => {
          expect(rule(stylesheet.rules, selector).get(property)).toBe(value);
        },
      );

      it("contains no hardcoded colors", () => {
        expect(hardcodedColors(readCss(`src/features/shell/${file}`))).toEqual(
          [],
        );
      });
    });
  }
});

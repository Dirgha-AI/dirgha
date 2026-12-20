import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { THEME_PREFERENCES } from "../app/appearance";
import {
  DARK_IMPORTED_THEME_BASE,
  IMPORTED_THEME_TOKEN_NAMES,
  LIGHT_IMPORTED_THEME_BASE,
} from "../app/importedTheme";

// Vitest may run from the repository root (`--root desktop`) or from the
// project folder (desktop/); jsdom leaves import.meta.url as a non-file URL,
// so walk up from the working directory until the stylesheet is found.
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

// Comments are stripped first: the declaration regex below is not a CSS parser,
// so a `word:` inside prose swallows everything up to the next real semicolon —
// and with it the declaration that followed.
const CSS = readFileSync(projectFile("src/styles/generated-tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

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

  const body = CSS.slice(bodyStart, index);
  const declarations = new Map<string, string>();
  for (const [, property, value] of body.matchAll(
    /([\w-]+)\s*:\s*([^;]+);/g,
  )) {
    declarations.set(property.trim(), value.replace(/\s+/g, " ").trim());
  }
  return declarations;
}

describe("dark palette", () => {
  // CSS cannot share one declaration block between a media query and a
  // selector, so the dark values are written twice. Copies drift silently —
  // exactly the failure this project hit in its model catalog — so the copy
  // is pinned here rather than trusted.
  // The inner rule, not the @media wrapper: starting at the wrapper would
  // make the selector line itself look like a declaration.
  const fromMediaQuery = declarationsAfter(':root:not([data-theme="light"])');
  const fromAttribute = declarationsAfter(':root[data-theme="dark"]');

  it("declares the same properties in both places", () => {
    expect([...fromAttribute.keys()].sort()).toEqual(
      [...fromMediaQuery.keys()].sort(),
    );
  });

  it("gives every property the same value in both places", () => {
    expect(Object.fromEntries(fromAttribute)).toEqual(
      Object.fromEntries(fromMediaQuery),
    );
  });

  it("covers the palette rather than a token or two", () => {
    // A guard against the parser silently matching an empty block.
    expect(fromMediaQuery.size).toBeGreaterThan(25);
  });
});

describe("optional palettes", () => {
  // A theme that forgets a token does not fail loudly — the base :root value
  // shows through, so one component keeps a light surface inside a dark
  // palette and nothing anywhere reports it. Dark is the reference set because
  // it overrides exactly the palette and nothing else.
  const reference = [...declarationsAfter(':root[data-theme="dark"]').keys()];

  // Driven off the real list, so adding a name to THEME_PREFERENCES without
  // writing its palette fails here rather than shipping a half-themed app.
  // Two names are exempt: "system" sets no attribute at all, and "light" is
  // the base :root, so its block carries only `color-scheme`.
  const palettes = THEME_PREFERENCES.filter(
    (theme) =>
      theme !== "system" && theme !== "light" && theme !== "imported",
  );

  it("checks every theme the picker offers", () => {
    expect(palettes.length).toBeGreaterThanOrEqual(3);
  });

  it.each(palettes)("%s declares the whole palette", (theme) => {
    const declared = [
      ...declarationsAfter(`:root[data-theme="${theme}"]`).keys(),
    ];
    expect(declared.sort()).toEqual([...reference].sort());
  });

  it.each(palettes)("%s pins its own color-scheme", (theme) => {
    // Native controls follow this, not the custom properties.
    expect(
      declarationsAfter(`:root[data-theme="${theme}"]`).get("color-scheme"),
    ).toMatch(/^(light|dark)$/);
  });
});

describe("imported palette contract", () => {
  const rootDeclarations = declarationsAfter(":root {");
  const darkDeclarations = declarationsAfter(':root[data-theme="dark"]');
  const reference = [...darkDeclarations.keys()].filter((name) =>
    name.startsWith("--"),
  );

  it("fills exactly the same token set as every built-in palette", () => {
    expect([...IMPORTED_THEME_TOKEN_NAMES].sort()).toEqual(reference.sort());
  });

  it("keeps both fallback bases synchronized with generated tokens", () => {
    for (const token of IMPORTED_THEME_TOKEN_NAMES) {
      expect(LIGHT_IMPORTED_THEME_BASE[token]).toBe(rootDeclarations.get(token));
      expect(DARK_IMPORTED_THEME_BASE[token]).toBe(darkDeclarations.get(token));
    }
  });

  it("uses the ordinary data-theme selector", () => {
    const imported = declarationsAfter(':root[data-theme="imported"]');
    expect(imported.get("color-scheme")).toBe("var(--imported-color-scheme)");
    expect(imported.get("color")).toBe("var(--text-primary)");
    expect(imported.get("background")).toBe("var(--surface-shell)");
  });
});

describe("bundled fonts", () => {
  // The interface and code faces are self-hosted OFL files, not a network
  // request. A missing or mis-encoded file silently falls back to a system
  // face, which is exactly the kind of drift a screenshot review misses.
  const FONTS_CSS = readFileSync(projectFile("src/styles/fonts.css"), "utf8");
  // Licence file names are case-sensitive on Linux checkouts: name them
  // explicitly rather than deriving one from the font slug.
  const FACES = [
    [
      "Google Sans Flex",
      "src/assets/fonts/google-sans-flex-latin.woff2",
      "src/assets/fonts/OFL-Google-Sans-Flex.txt",
    ],
    [
      "Google Sans Code",
      "src/assets/fonts/google-sans-code-latin.woff2",
      "src/assets/fonts/OFL-Google-Sans-Code.txt",
    ],
  ] as const;

  it.each(FACES)("declares and ships %s", (family, file) => {
    expect(FONTS_CSS).toContain(`font-family: "${family}"`);
    expect(FONTS_CSS).toContain(file.split("/").pop());
    const bytes = readFileSync(projectFile(file));
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("wOF2");
  });

  it("puts both faces at the front of their stacks", () => {
    const rootDeclarations = declarationsAfter(":root {");
    expect(rootDeclarations.get("--font-ui")).toContain('"Google Sans Flex"');
    expect(rootDeclarations.get("--font-mono")).toContain('"Google Sans Code"');
  });

  it.each(FACES)("ships the OFL licence for %s", (_, _file, licencePath) => {
    const licence = readFileSync(projectFile(licencePath), "utf8");
    expect(licence).toContain("SIL OPEN FONT LICENSE");
  });
});

describe("palette contrast", () => {
  // Every text token can land on any surface, and a palette that is pleasant
  // as a whole can still hide one pair at 4.39:1. WCAG AA needs 4.5:1 for
  // normal text, so each pair is checked rather than eyeballed per screen.
  const headings: Array<[string, string]> = [
    ["light", ":root {"],
    ["dark", ':root[data-theme="dark"]'],
    ...THEME_PREFERENCES.filter(
      (theme) => theme !== "system" && theme !== "light" && theme !== "imported",
    ).map((theme): [string, string] => [theme, `:root[data-theme="${theme}"]`]),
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

  function luminance([red, green, blue]: number[]): number {
    return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  }

  function rgb(value: string | undefined): number[] | null {
    const match = value?.match(/^#([0-9a-f]{6})$/i);
    if (!match) return null;
    return [0, 2, 4].map((offset) => parseInt(match[1].slice(offset, offset + 2), 16));
  }

  function contrast(foreground: number[], background: number[]): number {
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  }

  it.each(headings)("%s keeps every text token readable on every surface", (theme, selector) => {
    const palette = declarationsAfter(selector);
    const surfaces = SURFACES.map((token) => [token, rgb(palette.get(token))] as const);
    const failures: string[] = [];
    for (const textToken of TEXT) {
      const foreground = rgb(palette.get(textToken));
      if (!foreground) continue;
      for (const [surfaceToken, background] of surfaces) {
        if (!background) continue;
        const ratio = contrast(foreground, background);
        if (ratio < 4.5) {
          failures.push(`${theme}: ${textToken} on ${surfaceToken} = ${ratio.toFixed(2)}:1`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it.each(headings)("%s keeps accent text readable on the accent fill", (theme, selector) => {
    const palette = declarationsAfter(selector);
    const accent = rgb(palette.get("--signal"));
    const onAccent = rgb(palette.get("--text-on-accent"));
    if (!accent || !onAccent) return;
    expect(contrast(onAccent, accent)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("terminal palette", () => {
  // xterm paints a canvas, so it takes colours as JS config and cannot read a
  // custom property. That makes TerminalPanel.tsx a second copy of these four
  // tokens, and the two had already drifted apart — the panel green (#171b19),
  // the terminal blue (#171a20) — leaving a visible seam between them.
  const TERMINAL = readFileSync(
    projectFile("src/features/workbench/TerminalPanel.tsx"),
    "utf8",
  );
  const rootDeclarations = declarationsAfter(":root {");

  it.each([
    ["--surface-terminal", "background"],
    ["--text-terminal", "foreground"],
  ])("gives %s the same value as xterm's %s", (variable, option) => {
    const token = rootDeclarations.get(variable);
    expect(token).toMatch(/^#[0-9a-f]{6}$/);
    expect(TERMINAL).toContain(`${option}: "${token}"`);
  });
});

describe("theme override selectors", () => {
  it("lets an explicit light choice beat a dark OS", () => {
    expect(CSS).toContain(':root:not([data-theme="light"])');
  });

  it("lets an explicit dark choice beat a light OS", () => {
    expect(CSS).toContain(':root[data-theme="dark"]');
  });
});

describe("appearance variables", () => {
  const rootDeclarations = declarationsAfter(":root {");

  // Declared even when they are empty: a preference var that no stack consumes
  // is a setting that silently does nothing, and one that is consumed without
  // being declared makes its whole declaration invalid at computed-value time.
  it.each([
    "--conversation-width",
    "--font-size-base",
    "--font-ui-preferred",
    "--font-mono-preferred",
  ])("declares a default for %s", (variable) => {
    expect(rootDeclarations.has(variable)).toBe(true);
  });

  it("routes the root font through both variables", () => {
    // The root reads the interface stack, and that stack starts with the
    // preference; titles use their own stack, which must start with it too.
    expect(rootDeclarations.get("font-family")).toBe("var(--font-ui)");
    expect(rootDeclarations.get("--font-ui")).toContain(
      "var(--font-ui-preferred)",
    );
    expect(rootDeclarations.get("--font-display")).toContain(
      "var(--font-ui-preferred)",
    );
    expect(rootDeclarations.get("font-size")).toBe("var(--font-size-base)");
  });

  it("routes the monospace stack through its own variable", () => {
    // Code, commands, paths and terminal output use --font-mono, so a
    // monospace preference that is not part of this stack would look applied
    // and change nothing.
    expect(rootDeclarations.get("--font-mono")).toContain(
      "var(--font-mono-preferred)",
    );
  });
});

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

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

/** Return declarations for any rule containing this exact selector. */
function declarations(css: string, selector: string): string {
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((item) => item.trim());
    if (selectors.includes(selector)) return match[2] ?? "";
  }
  throw new Error(`Missing CSS rule containing ${selector}`);
}

const sidebar = readCss("src/features/navigation/DesktopSidebar.module.css");
const management = readCss(
  "src/features/management/ManagementWorkspace.module.css",
);
const telemetry = readCss("src/features/telemetry/Telemetry.module.css");

describe("navigation and form layout contracts", () => {
  it("gives overflowing destinations vertical scroll ownership", () => {
    const rule = declarations(sidebar, ".destinations");
    expect(rule).toMatch(/min-height:\s*0/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
    expect(rule).toMatch(/overscroll-behavior:\s*contain/);
  });

  it("keeps the command-palette shortcut in the same row as its label", () => {
    expect(declarations(sidebar, ".destinations button")).toContain(
      "grid-template-columns: 18px minmax(0, 1fr) auto",
    );
    expect(declarations(sidebar, ".shortcutHint")).toMatch(
      /white-space:\s*nowrap/,
    );
  });

  it("keeps checkboxes and their labels together in management form grids", () => {
    const label = declarations(
      management,
      '.formGrid label:has(> input[type="checkbox"])',
    );
    expect(label).toMatch(/display:\s*flex/);
    expect(label).toMatch(/align-items:\s*center/);

    const input = declarations(
      management,
      '.formGrid label > input[type="checkbox"]',
    );
    expect(input).toMatch(/width:\s*16px/);
    expect(input).toMatch(/height:\s*16px/);
    expect(input).toMatch(/min-height:\s*16px/);
    expect(input).toMatch(/flex:\s*0 0 16px/);
  });

  it("does not render missing empty-state masks as solid squares", () => {
    for (const id of ["extensions", "marketplace"]) {
      for (const kind of ["emptyCopy", "emptyState"]) {
        const root = id === "marketplace" ? "" : ".page";
        const selector = `${root}[aria-labelledby="${id}-title"] .${kind}::before`;
        expect(declarations(management, selector)).toContain("puzzle-piece-light.svg");
      }
    }
    expect(
      declarations(
        management,
        '.page[aria-labelledby="science-title"] .emptyState::before',
      ),
    ).toMatch(/display:\s*none/);
  });
});

describe("telemetry consent dialog layout contracts", () => {
  it("keeps the answers in a pinned footer outside the scrolling body", () => {
    const dialog = declarations(telemetry, ".dialog");
    expect(dialog).toMatch(/display:\s*flex/);
    expect(dialog).toMatch(/flex-direction:\s*column/);
    expect(dialog).toMatch(/overflow:\s*hidden/);
    expect(dialog).toMatch(/max-height:/);
    const body = declarations(telemetry, ".dialogBody");
    expect(body).toMatch(/min-height:\s*0/);
    expect(body).toMatch(/overflow-y:\s*auto/);
    const footer = declarations(telemetry, ".dialogFooter");
    expect(footer).toMatch(/flex:\s*none/);
  });

  it("keeps the settings card footer aligned like the dialog footer", () => {
    const footer = declarations(telemetry, ".card footer");
    expect(footer).toMatch(/display:\s*flex/);
    expect(footer).toMatch(/justify-content:\s*flex-end/);
  });
});

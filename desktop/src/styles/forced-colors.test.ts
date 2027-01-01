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

const CSS = readFileSync(projectFile("src/styles/tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

function forcedColorsBlock(): string {
  const start = CSS.indexOf("@media (forced-colors: active)");
  expect(start).toBeGreaterThanOrEqual(0);
  return CSS.slice(start, CSS.indexOf("}", CSS.indexOf("}", start) + 1) + 1);
}

describe("forced-colors support", () => {
  it("keeps selected/current boundaries visible with system colours", () => {
    const block = forcedColorsBlock();
    expect(block).toContain("Highlight");
    expect(block).toContain("HighlightText");
    expect(block).toContain('[data-active="true"]');
    expect(CSS).not.toContain("forced-color-adjust: none");
  });
});

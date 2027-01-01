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

const doc = readFileSync(
  projectFile("docs/experience/SCREENS-AND-FLOWS.md"),
  "utf8",
);
const meta = readFileSync(
  projectFile("desktop/src/features/settings/settingsSectionMeta.ts"),
  "utf8",
);

describe("SCREENS-AND-FLOWS settings availability", () => {
  it("lists each Settings section with the availability the code declares", () => {
    const docState = new Map<string, string>();
    for (const row of doc.matchAll(/^\| (?:Agent|Review|Organization) \| (.+) \|$/gm)) {
      for (const cell of row[1]!.matchAll(/([^(·]+?) \((available|unavailable)\)/g)) {
        docState.set(cell[1]!.trim(), cell[2]!);
      }
    }
    const codeState = new Map<string, string>();
    for (const entry of meta.matchAll(/label: "([^"]+)",\s+availability: "(available|unavailable)"/g)) {
      codeState.set(entry[1]!, entry[2]!);
    }
    const mismatches: string[] = [];
    for (const [label, state] of docState) {
      const actual = codeState.get(label);
      if (actual !== undefined && actual !== state) {
        mismatches.push(`${label}: doc says ${state}, code says ${actual}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

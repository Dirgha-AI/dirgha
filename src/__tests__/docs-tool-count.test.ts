import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function builtInToolCount(): number {
  const source = readFileSync(join(repo, "src/tools/index.ts"), "utf8");
  const start = source.indexOf("export const builtInTools");
  const array = source.slice(source.indexOf("[", start), source.indexOf("];", start));
  return array
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => /^\w+Tool$/.test(line)).length;
}

describe("docs tool counts", () => {
  it("never state a built-in tool count that differs from the registry", () => {
    const count = builtInToolCount();
    const docs = readdirSync(join(repo, "docs"))
      .filter((name) => name.endsWith(".md"))
      .map((name) => join("docs", name))
      .concat("README.md");
    const mismatches: string[] = [];
    for (const doc of docs) {
      const text = readFileSync(join(repo, doc), "utf8");
      for (const match of text.matchAll(/(\d+)\s+built-in\s+tools?\b/gi)) {
        if (Number(match[1]) !== count) mismatches.push(`${doc}: "${match[0]}", registry has ${count}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

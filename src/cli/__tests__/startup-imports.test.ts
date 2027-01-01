/**
 * Startup import-floor guard (audit-synthesis row 120).
 *
 * The CLI entry must stay cheap to import: its static import graph may reach
 * Node builtins, the flag parser, the help text and the manifest-only
 * subcommand barrel — never a subcommand implementation module. A static
 * import of one verb would put that verb's whole dependency graph (agent loop,
 * provider SDKs, TUI, MCP clients) back on every ordinary command's startup
 * path.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const mainEntry = join(repoRoot, "src", "cli", "main.ts");
const barrelPath = join(repoRoot, "src", "cli", "subcommands", "index.ts");
const helpTextPath = join(repoRoot, "src", "cli", "help-text.ts");

/** Static (eager) import/export-from specifiers only; type-only and dynamic imports are ignored. */
function staticImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(/^(?:import|export)\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/^import\s+["']([^"']+)["']/gm)) {
    specs.push(match[1]);
  }
  return specs;
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier.replace(/\.js$/, ".ts"));
  for (const candidate of [base, join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function eagerImportGraph(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of staticImportSpecifiers(readFileSync(file, "utf8"))) {
      const next = resolveLocalImport(file, specifier);
      if (next) queue.push(next);
    }
  }
  return [...seen].map((file) => relative(repoRoot, file).split(sep).join("/"));
}

describe("CLI startup import floor", () => {
  it("the main entry eagerly loads no subcommand implementation module", () => {
    const graph = eagerImportGraph(mainEntry);
    expect(graph).toContain("src/cli/subcommands/index.ts");
    const eagerSubcommands = graph.filter(
      (file) => file.startsWith("src/cli/subcommands/") && file !== "src/cli/subcommands/index.ts",
    );
    expect(eagerSubcommands).toEqual([]);
  });

  it("the subcommand barrel stays manifest-only (dynamic loaders, no static imports)", () => {
    const source = readFileSync(barrelPath, "utf8");
    expect(staticImportSpecifiers(source)).toEqual([]);
    expect(source).toContain('entry("doctor", async () => (await import("./doctor.js")).doctorSubcommand)');
  });

  it("help-text has no imports so --help skips the module graph", () => {
    expect(staticImportSpecifiers(readFileSync(helpTextPath, "utf8"))).toEqual([]);
  });
});

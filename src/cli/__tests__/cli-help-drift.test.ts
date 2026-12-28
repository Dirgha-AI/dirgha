/**
 * Drift guard: `dirgha --help` (src/cli/help-text.ts) must list every
 * subcommand in SUBCOMMAND_MANIFEST, and docs/CLI-REFERENCE.md must be the
 * exact help text. Keeps the CLI help and the in-repo CLI reference generated
 * from one source instead of hand-maintained in parallel.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_HELP } from "../help-text.js";
import { SUBCOMMAND_MANIFEST } from "../subcommands/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

/** Verbs main.ts / the launcher dispatch outside SUBCOMMAND_MANIFEST. */
const TOP_LEVEL_VERBS = [
  "login",
  "logout",
  "setup",
  "auth",
  "fleet",
  "orchestra",
  "submit-paper",
  "gateway",
  "proxy",
  "connect",
];

function helpVerbs(): string[] {
  const start = CLI_HELP.indexOf("Subcommands:");
  const end = CLI_HELP.indexOf("Options:");
  const block = CLI_HELP.slice(start, end);
  const verbs = new Set<string>();
  for (const line of block.split("\n")) {
    // Entries start with exactly two spaces; wrapped continuation lines are
    // indented further and are not commands.
    if (!line.startsWith("  ") || line.startsWith("   ")) continue;
    const command = line.slice(2).split(/\s{2,}/)[0] ?? "";
    for (const part of command.split(" / ")) {
      const match = part.trim().match(/^([a-z][a-z0-9-]*)/);
      if (match) verbs.add(match[1]!);
    }
  }
  return [...verbs];
}

describe("CLI --help drift guard", () => {
  it("lists every subcommand in SUBCOMMAND_MANIFEST", () => {
    const listed = new Set(helpVerbs());
    const missing = SUBCOMMAND_MANIFEST.map((entry) => entry.name).filter(
      (name) => !listed.has(name),
    );
    expect(missing).toEqual([]);
  });

  it("does not list a verb that no dispatcher handles", () => {
    const known = new Set<string>([
      ...TOP_LEVEL_VERBS,
      ...SUBCOMMAND_MANIFEST.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]),
    ]);
    const unknown = helpVerbs().filter((verb) => !known.has(verb));
    expect(unknown).toEqual([]);
  });

  it("documents the universal help and version verbs", () => {
    expect(CLI_HELP).toMatch(/-h, --help\s+This help \(also: dirgha help \[<verb>\]\)/);
    expect(CLI_HELP).toMatch(/-V, --version\s+Print the package version \(also: dirgha version\)/);
  });

  it("keeps docs/CLI-REFERENCE.md identical to --help", () => {
    const doc = readFileSync(join(repoRoot, "docs", "CLI-REFERENCE.md"), "utf8");
    expect(doc).toContain(CLI_HELP.trimEnd());
  });
});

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

/** The six first-level groups of the --help command index. */
const HELP_GROUPS = [
  "Run: coding and automation:",
  "Govern: control, approvals, policy and connections:",
  "Train & serve: models, servers and integrations:",
  "Evidence:",
  "Diagnostics:",
  "Reference:",
];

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
      "config",
      ...SUBCOMMAND_MANIFEST.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]),
    ]);
    const unknown = helpVerbs().filter((verb) => !known.has(verb));
    expect(unknown).toEqual([]);
  });

  it("opens with the first-run path before Usage", () => {
    const start = CLI_HELP.indexOf("Start here:");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(CLI_HELP.indexOf("Usage:"));
    expect(CLI_HELP).toContain(
      "Start here: dirgha init → dirgha login → dirgha models default <id> → dirgha status → dirgha chat",
    );
  });

  it("indexes every subcommand under the six help groups", () => {
    const start = CLI_HELP.indexOf("Subcommands:");
    const end = CLI_HELP.indexOf("Options:");
    const lines = CLI_HELP.slice(start, end).split("\n").slice(1);
    const groups = new Map<string, number>();
    let current = "";
    for (const line of lines) {
      if (line.length > 0 && !line.startsWith(" ")) {
        current = line;
        groups.set(current, 0);
        continue;
      }
      if (line.startsWith("  ") && !line.startsWith("   ")) {
        groups.set(current, (groups.get(current) ?? 0) + 1);
      }
    }
    expect([...groups.keys()]).toEqual(HELP_GROUPS);
    for (const [name, count] of groups) {
      expect(count, `commands in ${name}`).toBeGreaterThan(0);
    }
  });

  it("documents the universal help and version verbs", () => {
    expect(CLI_HELP).toMatch(/-h, --help\s+This help \(also: dirgha help \[<verb>\]\)/);
    expect(CLI_HELP).toMatch(/-V, --version\s+Print the package version \(also: dirgha version\)/);
  });

  it("documents the global diagnostics flags and their effect", () => {
    expect(CLI_HELP).toMatch(/--log-level <level>\s+.*DEBUG \| INFO \| WARN \| ERROR/);
    expect(CLI_HELP).toMatch(/--print-logs\s+.*stderr/);
    expect(CLI_HELP).toContain("DIRGHA_LOG_LEVEL");
    expect(CLI_HELP).toContain("DIRGHA_PRINT_LOGS");
  });

  it("keeps the diagnostics reference table and doctor examples in CLI-REFERENCE.md", () => {
    const doc = readFileSync(join(repoRoot, "docs", "CLI-REFERENCE.md"), "utf8");
    expect(doc).toContain("## Global diagnostics");
    expect(doc).toContain("| `--log-level <level>` | `DEBUG`, `INFO`, `WARN`, `ERROR`");
    expect(doc).toContain("| `--print-logs` | Boolean switch |");
    expect(doc).toContain("## `doctor`");
    expect(doc).toContain("dirgha --log-level DEBUG doctor --json");
    expect(doc).toContain("dirgha --print-logs doctor --json");
  });

  it("keeps docs/CLI-REFERENCE.md identical to --help", () => {
    const doc = readFileSync(join(repoRoot, "docs", "CLI-REFERENCE.md"), "utf8");
    expect(doc).toContain(CLI_HELP.trimEnd());
  });
});

#!/usr/bin/env node
/**
 * render-cli-reference.mjs — generate docs/CLI-REFERENCE.md from the CLI help.
 *
 * The in-repo CLI reference is rendered from the same `CLI_HELP` string that
 * `dirgha --help` prints (src/cli/help-text.ts), so the two cannot drift.
 *
 * Usage:
 *   node scripts/render-cli-reference.mjs --write   # write docs/CLI-REFERENCE.md
 *   node scripts/render-cli-reference.mjs --check   # exit 1 when it is stale
 *
 * Exit codes: 0 up to date / written, 1 stale, 2 usage error. Apache-2.0.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const HELP_SRC = path.join(ROOT, "src", "cli", "help-text.ts");
const OUT_FILE = path.join(ROOT, "docs", "CLI-REFERENCE.md");

/** Extract the CLI_HELP template literal from help-text.ts (no interpolation). */
export function readCliHelp(root = ROOT) {
  const source = fs.readFileSync(path.join(root, "src", "cli", "help-text.ts"), "utf8");
  const match = source.match(/export const CLI_HELP = `([\s\S]*?)`;\s*$/m);
  if (!match) throw new Error("CLI_HELP template literal not found in src/cli/help-text.ts");
  const help = match[1];
  if (help.includes("${")) throw new Error("CLI_HELP contains interpolation; update render-cli-reference.mjs");
  return help.replace(/\\`/g, "`").replace(/\\\$/g, "$");
}

export function renderCliReference(help) {
  return [
    "# CLI reference",
    "",
    "<!-- Generated from src/cli/help-text.ts by scripts/render-cli-reference.mjs. Do not edit by hand. -->",
    "",
    "The block below is the exact text `dirgha --help` (or `dirgha help`) prints.",
    "Additional reference tables and examples follow. Regenerate with",
    "`node scripts/render-cli-reference.mjs --write`; CI fails when this file drifts from the CLI.",
    "",
    "Related: [EXIT-CODES.md](EXIT-CODES.md), [getting-started.md](getting-started.md),",
    "[receipts.md](receipts.md).",
    "",
    "```text",
    help.replace(/\n$/, ""),
    "```",
    "",
    "## Global diagnostics",
    "",
    "| Flag | Accepted values | Effect |",
    "| --- | --- | --- |",
    "| `--log-level <level>` | `DEBUG`, `INFO`, `WARN`, `ERROR` (case-insensitive; default `INFO`) | Sets the minimum severity for diagnostic log lines. |",
    "| `--print-logs` | Boolean switch | Prints diagnostic log lines to stderr, filtered by `--log-level`. |",
    "",
    "These are global options. Place them before the command so the top-level parser handles them.",
    "",
    "## `doctor`",
    "",
    "Set the diagnostic threshold to `DEBUG` before running the readiness check:",
    "",
    "```bash",
    "dirgha --log-level DEBUG doctor --json",
    "```",
    "",
    "Enable diagnostic output on stderr (the default threshold is `INFO`):",
    "",
    "```bash",
    "dirgha --print-logs doctor --json",
    "```",
    "",
  ].join("\n");
}

function main(argv) {
  const mode = argv[0];
  if (mode !== "--write" && mode !== "--check") {
    process.stderr.write("usage: render-cli-reference.mjs --write|--check\n");
    return 2;
  }
  const expected = renderCliReference(readCliHelp());
  if (mode === "--write") {
    fs.writeFileSync(OUT_FILE, expected, "utf8");
    process.stdout.write("wrote docs/CLI-REFERENCE.md\n");
    return 0;
  }
  const actual = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, "utf8") : "";
  if (actual === expected) {
    process.stdout.write("docs/CLI-REFERENCE.md is up to date\n");
    return 0;
  }
  process.stderr.write(
    "docs/CLI-REFERENCE.md is stale — run: node scripts/render-cli-reference.mjs --write\n",
  );
  return 1;
}

const isMain = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return path.resolve(invoked) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}

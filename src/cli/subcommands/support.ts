/**
 * `dirgha support bundle` - collect a diagnostic support bundle.
 *
 * Collects versions, a lock summary, policy ids, the last N receipt
 * headers, and redacted logs from standard locations, then writes a
 * zip of stored entries to `--out`. No secrets: log text is redacted
 * (home paths become `~`, secret-shaped tokens become [REDACTED]) and
 * receipt headers exclude signature/fieldDigests.
 */

import { writeFile } from "node:fs/promises";
import { stdout, stderr } from "node:process";
import { resolve } from "node:path";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { collectSupportBundle, writeStoredZip } from "../support-bundle.js";

const HELP = `Usage: dirgha support bundle [--out <path>] [--count <n>]

Collect a diagnostic support bundle: versions, lock summary, policy ids,
the last N receipt headers, and redacted logs. Writes a zip.

Options:
  --out <path>   Write the bundle (zip) to this path. Required.
  --count <n>   Number of receipt headers to include (default 5).
  --help, -h     Show this help.
`;

interface ParsedArgs {
  action?: string;
  out?: string;
  count?: number;
  errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let action: string | undefined;
  let out: string | undefined;
  let count: number | undefined;
  const errors: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      return { action: "help", errors };
    }
    if (argument === "--out") {
      out = argv[++index];
      if (!out) errors.push("--out requires a path");
      continue;
    }
    if (argument === "--count") {
      const value = argv[++index];
      if (value === undefined || !/^\d+$/.test(value) || Number.parseInt(value, 10) < 1) {
        errors.push("--count requires a positive integer");
      } else {
        count = Number.parseInt(value, 10);
      }
      continue;
    }
    if (argument.startsWith("--")) {
      errors.push(`unknown option: ${argument}`);
      continue;
    }
    if (action === undefined) action = argument;
    else errors.push(`unexpected argument: ${argument}`);
  }
  return { action, out, count, errors };
}

export const supportSubcommand: Subcommand = {
  name: "support",
  description:
    "Collect a diagnostic support bundle (versions, lock, policy ids, receipt headers, redacted logs)",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseArgs(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n${HELP}`);
      return 2;
    }
    if (parsed.action === undefined || parsed.action === "help") {
      stdout.write(HELP);
      return 0;
    }
    if (parsed.action !== "bundle") {
      stderr.write(`Unknown support action: ${parsed.action}\n${HELP}`);
      return 2;
    }
    if (!parsed.out) {
      stderr.write("--out is required\n" + HELP);
      return 2;
    }
    if (parsed.count === undefined) parsed.count = 5;
    try {
      const files = await collectSupportBundle(ctx.cwd, parsed.count);
      const entries = Object.entries(files).map(([name, content]) => [name, content] as [string, string]);
      const zip = writeStoredZip(entries);
      const outPath = resolve(ctx.cwd, parsed.out);
      await writeFile(outPath, zip);
      stdout.write(`support bundle written to ${outPath} (${entries.length} files)\n`);
      return 0;
    } catch (error) {
      stderr.write(`SUPPORT_BUNDLE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};

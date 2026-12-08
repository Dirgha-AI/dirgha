/**
 * `dirgha evidence export|verify|path` — canonical local evidence commands.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import { createPublicKey, type KeyObject } from "node:crypto";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  EvidenceLedger,
  createEvidenceBundle,
  evidenceLedgerPath,
  exportJsonl,
  parseEvidenceBundle,
  parseJsonl,
  verifyBundle,
} from "../../evidence/index.js";

const HELP = `Usage: dirgha evidence <command> [options]

Commands:
  export [--out <bundle.json>] [--format json|jsonl] [--json]
      Export the local canonical receipt ledger as an evidence bundle.
  verify [--in <bundle.json|bundle.jsonl>] [--key <public.pem>] [--format json|jsonl] [--json]
      Verify a bundle file, or every local receipt when --in is omitted.
      A trusted public key is required.
  path
      Print the local evidence ledger path.

Options:
  --out <path>    Write the exported bundle to this file.
  --in <path>     Verify a bundle file instead of the local ledger.
  --key <path>    Trusted Ed25519 public key PEM for verification.
  --format <fmt>  Export format, or input format for verify --in (json or jsonl).
  --json          Print machine-readable JSON (default for export/verify).
  --help, -h      Show this help.
`;

type EvidenceFormat = "json" | "jsonl";

interface ParsedArgs {
  readonly command?: string;
  readonly out?: string;
  readonly input?: string;
  readonly key?: string;
  readonly format?: EvidenceFormat;
  readonly errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  let out: string | undefined;
  let input: string | undefined;
  let key: string | undefined;
  let format: EvidenceFormat | undefined;
  const errors: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") return { command: "help", out, input, key, format, errors };
    if (argument === "--json") continue;
    if (argument === "--out") {
      out = argv[++index];
      if (!out) errors.push("--out requires a path");
      continue;
    }
    if (argument === "--in") {
      input = argv[++index];
      if (!input) errors.push("--in requires a path");
      continue;
    }
    if (argument === "--key") {
      key = argv[++index];
      if (!key) errors.push("--key requires a path");
      continue;
    }
    if (argument === "--format") {
      const value = argv[++index];
      if (value === "json" || value === "jsonl") format = value;
      else errors.push("--format must be json or jsonl");
      continue;
    }
    if (argument.startsWith("--")) {
      errors.push(`unknown option: ${argument}`);
      continue;
    }
    if (command === undefined) command = argument;
    else errors.push(`unexpected argument: ${argument}`);
  }
  return { command, out, input, key, format, errors };
}

async function loadPublicKey(path: string): Promise<KeyObject> {
  return createPublicKey(await readFile(path, "utf8"));
}

export const evidenceSubcommand: Subcommand = {
  name: "evidence",
  description: "Export and offline-verify canonical Dirgha decision receipts",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseArgs(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    if (!parsed.command || parsed.command === "help") {
      stdout.write(HELP);
      return 0;
    }

    const ledger = new EvidenceLedger(evidenceLedgerPath(ctx.cwd));
    try {
      if (parsed.command === "path") {
        stdout.write(`${ledger.path}\n`);
        return 0;
      }
      if (parsed.command === "export") {
        const bundle = await ledger.export({ scope: ctx.cwd });
        const json = parsed.format === "jsonl"
          ? exportJsonl(bundle)
          : `${JSON.stringify(bundle, null, 2)}\n`;
        if (parsed.out) await writeFile(parsed.out, json, "utf8");
        else stdout.write(json);
        return 0;
      }
      if (parsed.command === "verify") {
        if (!parsed.key) {
          stderr.write("dirgha evidence verify requires --key <public.pem>\n");
          return 2;
        }
        if (parsed.format === "jsonl" && !parsed.input) {
          stderr.write("--format jsonl requires --in <bundle.jsonl>\n");
          return 2;
        }
        const publicKey = await loadPublicKey(parsed.key);
        let result;
        if (parsed.input) {
          const text = await readFile(parsed.input, "utf8");
          const bundle = parsed.format === "jsonl"
            ? createEvidenceBundle(parseJsonl(text))
            : parseEvidenceBundle(text);
          result = verifyBundle(bundle, publicKey);
        } else {
          result = await ledger.verify(publicKey);
        }
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return result.ok ? 0 : 1;
      }
      stderr.write(`Unknown evidence command: ${parsed.command}\n${HELP}`);
      return 2;
    } catch (error) {
      stderr.write(`EVIDENCE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};

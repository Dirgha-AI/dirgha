/**
 * `dirgha evidence export|verify|path` — canonical local evidence commands.
 *
 * `verify` has two modes:
 * - legacy bundle mode: `--in <bundle.json|bundle.jsonl> --key <public.pem>`
 *   verifies canonical decision receipts;
 * - release dossier mode: `verify <dossier> --profile <profile.json>
 *   --trust-store <trust.json>` verifies an `evidence.release/1` dossier
 *   offline against a profile and reports `verified` and `complete`
 *   separately (`legal_conformance` is always `NOT_ASSESSED`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { createPublicKey, type KeyObject } from "node:crypto";
import { dirname, join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  EvidenceLedger,
  ReleaseInputError,
  createEvidenceBundle,
  evidenceLedgerPath,
  exportJsonl,
  parseEvidenceBundle,
  parseJsonl,
  renderReleaseReportText,
  verifyBundle,
  verifyReleaseDossier,
} from "../../evidence/index.js";

const HELP = `Usage: dirgha evidence <command> [options]

Commands:
  export [--out <bundle.json>] [--format json|jsonl] [--json]
      Export the local canonical receipt ledger as an evidence bundle.
  verify [--in <bundle.json|bundle.jsonl>] [--key <public.pem>] [--format json|jsonl] [--json]
      Verify a bundle file, or every local receipt when --in is omitted.
      A trusted public key is required.
  verify <dossier> --profile <profile.json> --trust-store <trust.json>
         [--anchor <anchor.json>] [--max-anchor-age-ms <ms>]
         [--deployment <receipt.json>] [--rollback <receipt.json>]
         [--now <RFC3339>] [--out <report.json>] [--text]
      Verify an evidence.release/1 release dossier offline against a profile.
      Reports verified and complete separately; legal_conformance is always
      NOT_ASSESSED. Optional G3 inputs: --anchor verifies an evidence.anchor/1
      external anchor against the chain checkpoint and release digest (without
      it the report is not truncation-resistant); --max-anchor-age-ms fails an
      anchor older than the given age relative to the verification clock;
      --deployment verifies an evidence.deployment/1 deployed-instance receipt;
      --rollback verifies an evidence.rollback/1 rollback or safe-stop receipt.
      Exit 0 verified and complete, 1 verification or completeness failure,
      2 invalid input.
  path
      Print the local evidence ledger path.

Options:
  --out <path>          Write the exported bundle or verification report to this file.
  --in <path>           Verify a bundle file instead of the local ledger.
  --key <path>          Trusted Ed25519 public key PEM for bundle verification.
  --profile <path>      Release profile JSON (evidence.release-profile/1).
  --trust-store <path>  Trust store JSON (evidence.trust-store/1) for release dossiers.
  --anchor <path>       External anchor JSON (evidence.anchor/1), supplied separately
                        from the dossier package.
  --max-anchor-age-ms <ms>
                        Maximum anchor age in milliseconds relative to the
                        verification clock; an older anchor fails anchor.stale.
  --deployment <path>   Deployed-instance receipt JSON (evidence.deployment/1).
  --rollback <path>     Rollback or safe-stop receipt JSON (evidence.rollback/1).
  --now <RFC3339>       Verification time for release dossiers (not trusted time).
  --format <fmt>        Export format, or input format for verify --in (json or jsonl).
  --text                Print the release verification report as escaped text.
  --json                Print machine-readable JSON (default for export/verify).
  --help, -h            Show this help.
`;

type EvidenceFormat = "json" | "jsonl";

interface ParsedArgs {
  readonly command?: string;
  readonly positional?: string;
  readonly out?: string;
  readonly input?: string;
  readonly key?: string;
  readonly profile?: string;
  readonly trustStore?: string;
  readonly anchor?: string;
  readonly maxAnchorAgeMs?: number;
  readonly deployment?: string;
  readonly rollback?: string;
  readonly now?: string;
  readonly format?: EvidenceFormat;
  readonly text: boolean;
  readonly errors: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  let command: string | undefined;
  let positional: string | undefined;
  let out: string | undefined;
  let input: string | undefined;
  let key: string | undefined;
  let profile: string | undefined;
  let trustStore: string | undefined;
  let anchor: string | undefined;
  let maxAnchorAgeMs: number | undefined;
  let deployment: string | undefined;
  let rollback: string | undefined;
  let now: string | undefined;
  let format: EvidenceFormat | undefined;
  let text = false;
  const errors: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--help" || argument === "-h") {
      return { command: "help", positional, out, input, key, profile, trustStore, anchor, maxAnchorAgeMs, deployment, rollback, now, format, text, errors };
    }
    if (argument === "--json") continue;
    if (argument === "--text") {
      text = true;
      continue;
    }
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
    if (argument === "--profile") {
      profile = argv[++index];
      if (!profile) errors.push("--profile requires a path");
      continue;
    }
    if (argument === "--trust-store") {
      trustStore = argv[++index];
      if (!trustStore) errors.push("--trust-store requires a path");
      continue;
    }
    if (argument === "--anchor") {
      anchor = argv[++index];
      if (!anchor) errors.push("--anchor requires a path");
      continue;
    }
    if (argument === "--max-anchor-age-ms") {
      const value = argv[++index];
      const parsedValue = value === undefined ? Number.NaN : Number(value);
      if (!Number.isSafeInteger(parsedValue) || parsedValue < 0) {
        errors.push("--max-anchor-age-ms must be a non-negative integer");
      } else {
        maxAnchorAgeMs = parsedValue;
      }
      continue;
    }
    if (argument === "--deployment") {
      deployment = argv[++index];
      if (!deployment) errors.push("--deployment requires a path");
      continue;
    }
    if (argument === "--rollback") {
      rollback = argv[++index];
      if (!rollback) errors.push("--rollback requires a path");
      continue;
    }
    if (argument === "--now") {
      now = argv[++index];
      if (!now) errors.push("--now requires an RFC 3339 timestamp");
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
    else if (positional === undefined) positional = argument;
    else errors.push(`unexpected argument: ${argument}`);
  }
  return { command, positional, out, input, key, profile, trustStore, anchor, maxAnchorAgeMs, deployment, rollback, now, format, text, errors };
}

async function loadPublicKey(path: string): Promise<KeyObject> {
  return createPublicKey(await readFile(path, "utf8"));
}

async function readJsonFile(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ReleaseInputError(
      `cannot read ${label} ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ReleaseInputError(`malformed ${label} JSON: ${path}`);
  }
}

async function readDossierPackage(
  path: string,
): Promise<{ data: unknown; dir: string; displayPath: string }> {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new ReleaseInputError(`dossier path not found: ${path}`);
  }
  if (info.isDirectory()) {
    const file = join(path, "dossier.json");
    return { data: await readJsonFile(file, "dossier"), dir: path, displayPath: path };
  }
  if (!info.isFile()) {
    throw new ReleaseInputError(`dossier path is not a file or directory: ${path}`);
  }
  return { data: await readJsonFile(path, "dossier"), dir: dirname(path), displayPath: path };
}

export const evidenceSubcommand: Subcommand = {
  name: "evidence",
  description: "Export and offline-verify canonical Dirgha decision receipts and release dossiers",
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
        const releaseMode =
          parsed.profile !== undefined ||
          parsed.positional !== undefined ||
          parsed.trustStore !== undefined ||
          parsed.anchor !== undefined ||
          parsed.maxAnchorAgeMs !== undefined ||
          parsed.deployment !== undefined ||
          parsed.rollback !== undefined ||
          parsed.now !== undefined;
        if (releaseMode) {
          if (parsed.key) {
            stderr.write("--key cannot be combined with --profile; use --trust-store for release dossiers\n");
            return 2;
          }
          if (parsed.positional && parsed.input) {
            stderr.write("pass the dossier either positionally or with --in, not both\n");
            return 2;
          }
          const dossierPath = parsed.positional ?? parsed.input;
          if (!dossierPath) {
            stderr.write("dirgha evidence verify requires <dossier> when --profile is used\n");
            return 2;
          }
          if (!parsed.profile) {
            stderr.write("dirgha evidence verify <dossier> requires --profile <profile.json>\n");
            return 2;
          }
          if (!parsed.trustStore) {
            stderr.write(
              "dirgha evidence verify <dossier> --profile <profile.json> requires --trust-store <trust.json>\n",
            );
            return 2;
          }
          const dossierPackage = await readDossierPackage(dossierPath);
          const profileData = await readJsonFile(parsed.profile, "profile");
          const trustStoreData = await readJsonFile(parsed.trustStore, "trust store");
          const anchorData = parsed.anchor
            ? await readJsonFile(parsed.anchor, "anchor")
            : undefined;
          const deploymentData = parsed.deployment
            ? await readJsonFile(parsed.deployment, "deployment receipt")
            : undefined;
          const rollbackData = parsed.rollback
            ? await readJsonFile(parsed.rollback, "rollback receipt")
            : undefined;
          const report = await verifyReleaseDossier(
            dossierPackage.data,
            profileData,
            trustStoreData,
            {
              dossierDir: dossierPackage.dir,
              dossierPath: dossierPackage.displayPath,
              now: parsed.now,
              anchor: anchorData,
              anchorPath: parsed.anchor,
              maxAnchorAgeMs: parsed.maxAnchorAgeMs,
              deployment: deploymentData,
              rollback: rollbackData,
            },
          );
          const output = parsed.text
            ? renderReleaseReportText(report)
            : `${JSON.stringify(report, null, 2)}\n`;
          if (parsed.out) await writeFile(parsed.out, output, "utf8");
          else stdout.write(output);
          return report.verified && report.complete ? 0 : 1;
        }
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
      if (error instanceof ReleaseInputError) {
        stderr.write(`EVIDENCE_INPUT_INVALID: ${error.message}\n`);
        return 2;
      }
      stderr.write(`EVIDENCE_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  },
};

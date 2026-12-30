/**
 * `dirgha receipts` — joined receipt references, offline verification alias
 * and bundle export.
 *
 * Commands:
 *   list --job <job> [--json]
 *   verify ...            alias of the stable `dirgha receipt verify` entry
 *   export <job> --out <bundle.zip> [--json]
 *
 * `dirgha receipt verify` remains the canonical verification entry; this
 * module delegates to it so both spellings share one verifier.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  backendNote,
  emitFailure,
  emitSuccess,
  flagBool,
  flagString,
  handleServiceError,
  parseCliArgs,
  resolveService,
  type ParsedCliArgs,
  type ResolvedService,
} from "./jobs-cli-common.js";
import { buildJobReceiptBundle } from "../../jobs/index.js";
import { receiptSubcommand } from "./receipt.js";

const HELP = `Usage: dirgha receipts <command> [options]

Commands:
  list --job <job> [--json]
      Joined order/execution/verification/spend/external settlement refs.
  verify --in <file|-> [--key <pem>] [--trust-store <json>] [--json]
      Offline verification; alias of the stable \`dirgha receipt verify\`.
  export <job> --out <bundle.zip> [--json]
      Canonical docs, signatures, receipts, redacted public view and a
      verification manifest. No keys or private inputs by default.

Options:
  --job <job>             Job id for list
  --out <path>            Output ZIP path for export
  --state <path>          Local simulated state file
  --service-url <url>     Abundance service base URL (or DIRGHA_ABUNDANCE_URL)
  --json                  One machine-readable JSON envelope line
  --help, -h              Show this help
`;

function parse(argv: string[]): ParsedCliArgs {
  return parseCliArgs(argv, {
    values: ["mock-state", "service-url", "actor", "job", "out"],
  });
}

async function runList(parsed: ParsedCliArgs, resolved: ResolvedService): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = flagString(parsed, "job") ?? parsed.positionals[1];
  if (!jobId) return emitFailure(json, "INVALID_ARGUMENT", "receipts list requires --job <job>", 2);
  try {
    const result = await resolved.service.getReceipts(jobId);
    const data = { ...result, backend: resolved.backend };
    const human = [
      `job: ${result.job_id}`,
      ...result.receipts.map(
        (receipt) =>
          `${receipt.kind.padEnd(12)} ${receipt.receipt_id}  state=${receipt.state}  digest=${receipt.digest ?? "-"}`,
      ),
      backendNote(resolved),
    ].join("\n");
    emitSuccess(json, data, human);
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

async function runExport(
  parsed: ParsedCliArgs,
  ctx: SubcommandCtx,
  resolved: ResolvedService,
): Promise<number> {
  const json = flagBool(parsed, "json");
  const jobId = parsed.positionals[1];
  const outPath = flagString(parsed, "out");
  if (!jobId || !outPath) {
    return emitFailure(
      json,
      "INVALID_ARGUMENT",
      "receipts export requires <job> --out <bundle.zip>",
      2,
    );
  }
  try {
    const job = await resolved.service.getJob(jobId);
    if (!job.order) {
      return emitFailure(json, "INTERNAL", "service response has no order detail", 1);
    }
    const receipts = await resolved.service.getReceipts(jobId);
    const bundle = buildJobReceiptBundle({
      order: job.order,
      receipts: receipts.receipts,
    });
    const absoluteOut = resolve(ctx.cwd, outPath);
    writeFileSync(absoluteOut, bundle.zip);
    const data = {
      job_id: jobId,
      out: absoluteOut,
      bytes: bundle.zip.length,
      files: bundle.manifest.files.map((file) => file.path),
      manifest_digest: bundle.manifest_digest,
      manifest: bundle.manifest,
      simulated: resolved.simulated,
      backend: resolved.backend,
    };
    emitSuccess(
      json,
      data,
      [
        `Wrote ${absoluteOut} (${bundle.zip.length} bytes)`,
        `files: ${data.files.join(", ")}, manifest.json`,
        `manifest_digest: ${bundle.manifest_digest}`,
        backendNote(resolved),
      ].join("\n"),
    );
    return 0;
  } catch (error) {
    return handleServiceError(error, json);
  }
}

export const receiptsSubcommand: Subcommand = {
  name: "receipts",
  description: "Joined receipt references, offline verification alias and bundle export",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const command = argv[0];
    if (command === "verify") {
      return receiptSubcommand.run(argv, ctx);
    }
    const parsed = parse(argv);
    if (parsed.errors.length > 0) {
      stderr.write(`${parsed.errors.join("; ")}\n`);
      return 2;
    }
    if (!command || command === "help" || flagBool(parsed, "help")) {
      stdout.write(HELP);
      return 0;
    }
    const resolved = resolveService(parsed);
    switch (command) {
      case "list":
        return runList(parsed, resolved);
      case "export":
        return runExport(parsed, ctx, resolved);
      default:
        return emitFailure(
          flagBool(parsed, "json"),
          "INVALID_ARGUMENT",
          `unknown receipts command: ${command}`,
          2,
        );
    }
  },
};

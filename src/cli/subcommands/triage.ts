/**
 * `dirgha triage ci` — deterministic CI-failure triage.
 *
 * Reads a CI log from a file (or stdin), prints structured diagnoses as JSON
 * with `--json`, and optionally stages a local fixup commit in an isolated
 * worktree with `--stage`. Staging never pushes; the returned approval record
 * must be approved before any local apply.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stderr, stdin, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { analyzeCiLog } from "../../triage/analyze.js";
import { stageFixup } from "../../triage/stage.js";
import type { TriageAnalysis, StageFixupResult } from "../../triage/types.js";

const HELP = `Usage: dirgha triage ci [log-file|-] [options]

Analyze a CI failure log offline and print structured diagnoses. With
--stage, create an isolated local worktree, apply a deterministic fixer,
commit the fixup locally, and open a pending approval record. Staging
never pushes and never merges; applying a fixup requires an approved
record bound to the exact fixup id, branch, commit and diff digest.

Options:
  --json            Print machine-readable JSON.
  --stage           Stage a fixup commit for the diagnosed failure.
  --repo <path>     Repository root for --stage (default: current directory).
  --base <ref>      Base ref for the fixup worktree branch (default: HEAD).
  --audit <path>    JSONL audit file for --stage.
  --help, -h        Show this help.

Exit codes: 0 diagnosed/staged, 1 unknown/no_fix/fixer_error, 2 usage error.
`;

interface ParsedArgs {
  positionals: string[];
  json: boolean;
  stage: boolean;
  repo?: string;
  base?: string;
  audit?: string;
  help: boolean;
  error?: string;
}

const VALUE_FLAGS = new Set(["repo", "base", "audit"]);

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    json: false,
    stage: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--stage") {
      parsed.stage = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (!VALUE_FLAGS.has(name)) {
        parsed.error = `unknown option: --${name}`;
        return parsed;
      }
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || value.length === 0) {
        parsed.error = `--${name} requires a value`;
        return parsed;
      }
      if (name === "repo") parsed.repo = value;
      else if (name === "base") parsed.base = value;
      else parsed.audit = value;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      parsed.error = `unknown option: ${arg}`;
      return parsed;
    }
    parsed.positionals.push(arg);
  }
  return parsed;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function printAnalysisHuman(analysis: TriageAnalysis): void {
  if (analysis.status === "unknown") {
    stdout.write(`CI triage: unknown — ${analysis.reason ?? "unparseable log"}\n`);
    stdout.write(`${analysis.summary}\n`);
    return;
  }
  stdout.write(`CI triage: diagnosed (${analysis.diagnoses.length} group(s))\n`);
  if (analysis.failingStep) stdout.write(`Failing step: ${analysis.failingStep}\n`);
  for (const d of analysis.diagnoses) {
    const where = d.file
      ? `${d.file}${d.line !== undefined ? `:${d.line}` : ""}`
      : d.step
        ? `step ${d.step}`
        : "log";
    const symbol = d.symbol ? ` [${d.symbol}]` : "";
    stdout.write(
      `- [${d.errorClass}] ${where}${symbol}: ${d.message} (confidence ${d.confidence.toFixed(2)}, x${d.occurrences})\n`,
    );
  }
}

function printStageHuman(result: StageFixupResult): void {
  if (result.status === "staged") {
    stdout.write(`Staged fixup ${result.fixupId} on ${result.branch} (${result.commitSha.slice(0, 12)})\n`);
    stdout.write(`Base: ${result.baseCommit.slice(0, 12)} (${result.baseBranch}); worktree: ${result.worktreePath}\n`);
    stdout.write(`Fix: ${result.fixer.description}\n`);
    stdout.write(`Files: ${result.filesChanged.join(", ") || "(none)"}\n`);
    stdout.write(`Approval: ${result.approval.approvalId} (${result.approval.status})\n`);
    stdout.write("Not pushed. Apply requires an approved record bound to this fixup.\n");
    return;
  }
  stdout.write(`CI triage: ${result.status} — ${result.reason}\n`);
  stdout.write("Not pushed.\n");
}

export const triageSubcommand: Subcommand = {
  name: "triage",
  description: "Deterministic CI failure triage and approval-gated fixup staging",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const sub = argv[0];
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      stdout.write(HELP);
      return sub ? 0 : 2;
    }
    if (sub !== "ci") {
      stderr.write(`Unknown triage subcommand: "${sub}"\n${HELP}`);
      return 2;
    }
    const parsed = parseArgs(argv.slice(1));
    if (parsed.help) {
      stdout.write(HELP);
      return 0;
    }
    if (parsed.error) {
      stderr.write(`TRIAGE_ERROR: ${parsed.error}\n${HELP}`);
      return 2;
    }
    if (parsed.positionals.length > 1) {
      stderr.write("TRIAGE_ERROR: expected at most one log file\n");
      return 2;
    }

    const source = parsed.positionals[0];
    let log: string;
    try {
      if (!source || source === "-") {
        if (stdin.isTTY) {
          stderr.write("TRIAGE_ERROR: pass a log file or pipe the log on stdin\n");
          return 2;
        }
        log = await readStdin();
      } else {
        log = await readFile(resolve(ctx.cwd, source), "utf8");
      }
    } catch (error) {
      stderr.write(
        `TRIAGE_ERROR: could not read log: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }

    if (!parsed.stage) {
      const analysis = analyzeCiLog(log);
      if (parsed.json) stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
      else printAnalysisHuman(analysis);
      return analysis.status === "diagnosed" ? 0 : 1;
    }

    let result: StageFixupResult;
    try {
      result = await stageFixup({
        repoRoot: resolve(ctx.cwd, parsed.repo ?? "."),
        log,
        baseRef: parsed.base,
        auditPath: parsed.audit ? resolve(ctx.cwd, parsed.audit) : undefined,
      });
    } catch (error) {
      stderr.write(
        `TRIAGE_ERROR: staging failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
    if (parsed.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printStageHuman(result);
    return result.status === "staged" ? 0 : 1;
  },
};

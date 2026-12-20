/**
 * `dirgha browser-qa` — Browser QA journey loop.
 *
 * Usage:
 *   dirgha browser-qa run [--fixture] [--url <loopback-url>] [--out <dir>]
 *                         [--repo <path>] [--worktree-root <dir>]
 *                         [--audit-file <jsonl>] [--chromium <path>] [--json]
 *   dirgha browser-qa approve <run.json> --approver <id>
 *                         [--decision=approved|denied] [--note=<text>]
 *                         [--out <file>] [--json]
 *   dirgha browser-qa apply <run.json> --approval <file> [--repo <path>]
 *                         [--audit-file <jsonl>] [--json]
 *   dirgha browser-qa push
 *
 * `push` is deliberately unsupported: fixes are never auto-pushed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  applyApprovedFix,
  createApprovalRecord,
  loadFixProposalFromArtifact,
  pushFix,
  runJourney,
  type FixApproval,
} from "../../browser-qa/index.js";

function printHelp(): void {
  stdout.write(`Usage: dirgha browser-qa <command> [options]

Browser QA journey loop: run critical journeys in a real headless Chromium
against a local fixture app, capture screenshot/console/DOM evidence, generate
a failing regression test, and stage an approval-gated draft fix in an isolated
git worktree. Nothing is ever pushed.

Commands:
  run [--fixture] [--url <url>] [--out <dir>] [--repo <path>]
      [--worktree-root <dir>] [--audit-file <jsonl>] [--chromium <path>]
      [--json]
      Start the in-repo fixture app (default unless --url is given) and run
      the critical journey. On failure writes evidence/, regression/ and a
      draft fix proposal; on pass writes no fix. Missing Chromium reports an
      honest "unavailable" state.
  approve <run.json> --approver <id> [--decision=approved|denied]
          [--note=<text>] [--out <file>] [--json]
      Write an approval record bound to the proposal id and patch SHA-256.
  apply <run.json> --approval <file> [--repo <path>] [--audit-file <jsonl>]
        [--json]
      Apply an approved patch to the repository working tree; never pushes.
  push
      Always refused: auto-push is disabled.

Options:
  --fixture                 Use the in-repo local fixture app
  --url <url>               Loopback URL to test (localhost/127.0.0.1 only)
  --out <dir|file>          Output directory for run, or file for approve
  --repo <path>             Git repository root (default: current directory)
  --approver <id>           Human approver identifier (required for approve)
  --approval <path>         Approval record JSON file (required for apply)
  --audit-file <path>       Override the audit JSONL path
  --worktree-root <dir>     Parent directory for isolated worktrees
  --chromium <path>         Explicit Chromium executable path
  --json                    Emit structured JSON
  -h, --help                Show this help
`);
}

function flagString(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

async function writeJson(value: unknown, outFile?: string): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (outFile) {
    await writeFile(outFile, text, "utf8");
    return;
  }
  stdout.write(text);
}

function emitError(message: string, json: boolean): number {
  if (json) {
    stdout.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
  } else {
    stderr.write(`[dirgha browser-qa] ${message}\n`);
  }
  return 1;
}

export const browserQaSubcommand: Subcommand = {
  name: "browser-qa",
  description:
    "Browser QA loop: real-browser journeys, evidence, regression tests, approval-gated draft fixes",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help === true || flags.h === true) {
      printHelp();
      return 0;
    }

    if (sub === "push") {
      const res = pushFix();
      if (asJson) {
        stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stderr.write(`[dirgha browser-qa] ${res.reason}\n`);
      }
      return 1;
    }

    if (sub === "run") {
      const url = flagString(flags, "url");
      const outDir =
        flagString(flags, "out") ??
        join(homedir(), ".dirgha", "browser-qa", `run-${Date.now()}`);
      const repoPath = flagString(flags, "repo") ?? ctx.cwd;
      const worktreeRoot = flagString(flags, "worktree-root");
      const auditFile = flagString(flags, "audit-file");
      const chromiumExecutable = flagString(flags, "chromium");
      try {
        const run = await runJourney({
          ...(url ? { url } : {}),
          fixture: url ? false : flags.fixture !== false,
          outDir,
          repoPath,
          ...(worktreeRoot ? { worktreeRoot } : {}),
          ...(auditFile ? { auditFile } : {}),
          ...(chromiumExecutable ? { chromiumExecutable } : {}),
        });
        if (asJson) {
          stdout.write(`${JSON.stringify(run, null, 2)}\n`);
        } else {
          stdout.write(
            `status: ${run.status} · journey: ${run.journeyId} · steps: ${run.steps.filter((s) => s.ok).length}/${run.steps.length}\n`,
          );
          if (run.status === "unavailable") {
            stdout.write(`browser: unavailable (${run.browser.reason ?? "unknown"})\n`);
          }
          if (run.failedStepId) {
            stdout.write(`failed step: ${run.failedStepId}\n`);
          }
          if (run.evidence) {
            stdout.write(`evidence: ${run.evidence.evidencePath}\n`);
            stdout.write(`screenshot: ${run.evidence.screenshot.path}\n`);
          }
          if (run.regressionTest) {
            stdout.write(`regression test: ${run.regressionTest.path}\n`);
          }
          if (run.fixProposal) {
            stdout.write(
              `draft fix: ${run.fixProposal.id} (${run.fixProposal.state}) patch sha256 ${run.fixProposal.patchSha256}\n`,
            );
            stdout.write(`worktree: ${run.fixProposal.worktreePath}\n`);
          } else if (run.fixStatus) {
            stdout.write(`fix: ${run.fixStatus}${run.fixDetail ? ` (${run.fixDetail})` : ""}\n`);
          }
          stdout.write(`run artifact: ${join(run.outDir, "run.json")}\n`);
        }
        if (run.status === "passed") return 0;
        return run.status === "failed" ? 1 : 2;
      } catch (err) {
        return emitError(err instanceof Error ? err.message : String(err), asJson);
      }
    }

    if (sub === "approve") {
      const artifact = positionals[1];
      if (!artifact) return emitError("approve requires <run.json>", asJson);
      const approver = flagString(flags, "approver");
      if (!approver) return emitError("approve requires --approver <id>", asJson);
      const decisionRaw = flagString(flags, "decision") ?? "approved";
      if (decisionRaw !== "approved" && decisionRaw !== "denied") {
        return emitError("--decision must be approved or denied", asJson);
      }
      try {
        const proposal = await loadFixProposalFromArtifact(artifact);
        const record = createApprovalRecord(proposal, {
          approver,
          decision: decisionRaw,
          ...(flagString(flags, "note") ? { note: flagString(flags, "note") } : {}),
        });
        const outFile = flagString(flags, "out");
        await writeJson(record, outFile);
        if (!asJson && !outFile) {
          /* JSON already printed */
        }
        return 0;
      } catch (err) {
        return emitError(err instanceof Error ? err.message : String(err), asJson);
      }
    }

    if (sub === "apply") {
      const artifact = positionals[1];
      if (!artifact) return emitError("apply requires <run.json>", asJson);
      const approvalPath = flagString(flags, "approval");
      if (!approvalPath) return emitError("apply requires --approval <file>", asJson);
      try {
        const proposal = await loadFixProposalFromArtifact(artifact);
        const approval = JSON.parse(await readFile(approvalPath, "utf8")) as FixApproval;
        const result = await applyApprovedFix(proposal, approval, {
          ...(flagString(flags, "repo") ? { repoPath: flagString(flags, "repo") } : {}),
          ...(flagString(flags, "audit-file")
            ? { auditFile: flagString(flags, "audit-file") }
            : {}),
        });
        if (asJson) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.applied) {
          stdout.write(
            `applied ${result.proposalId} approved by ${result.approver ?? "unknown"} (not pushed)\n`,
          );
        } else {
          stderr.write(`[dirgha browser-qa] apply refused: ${result.reason ?? "unknown"}\n`);
        }
        return result.applied ? 0 : 1;
      } catch (err) {
        return emitError(err instanceof Error ? err.message : String(err), asJson);
      }
    }

    return emitError(`unknown browser-qa command "${sub}"`, asJson);
  },
};

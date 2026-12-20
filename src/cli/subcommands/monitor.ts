/**
 * `dirgha monitor` — production/on-call monitor loop.
 *
 * Usage:
 *   dirgha monitor triage --file <log> [--json] [--burst-window-ms=<n>]
 *   dirgha monitor propose --file <log> --repo <path> [--out <file>] [--json]
 *   dirgha monitor approve <proposal.json> --approver <id> [--out <file>] [--json]
 *   dirgha monitor apply <proposal.json> --approval <file> [--repo <path>] [--json]
 *   dirgha monitor rules [--json]
 *
 * `push` is deliberately unsupported: fixes are never auto-pushed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import { stdout, stderr } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  FIX_RULES,
  applyApprovedFix,
  createApprovalRecord,
  proposeFixes,
  pushFix,
  readProposalArtifact,
  triageLogs,
  type FixApproval,
} from "../../monitor/index.js";

function printHelp(): void {
  stdout.write(`Usage: dirgha monitor <command> [options]

Production/on-call monitor loop: deterministic log/alert ingestion, PII/secret
redaction, root-cause grouping with burst dedupe, and rule-based draft fix
proposals staged in an isolated git worktree. Applying requires an approval
record bound to the patch SHA-256. Nothing is ever pushed.

Commands:
  triage --file <log> [--json] [--burst-window-ms=<n>]
      Parse JSON/plain/stack-trace logs, redact PII/secrets, group root causes.
  propose --file <log> --repo <path> [--out <file>] [--worktree-root=<dir>]
          [--audit-file=<jsonl>] [--json]
      Create draft fix proposals in isolated worktrees; unmatched root causes
      are reported as "no automated fix; diagnosis only".
  approve <proposal.json> --approver <id> [--decision=approved|denied]
          [--note=<text>] [--out <file>] [--json]
      Write an approval record bound to the proposal id and patch SHA-256.
  apply <proposal.json> --approval <file> [--repo <path>]
          [--audit-file=<jsonl>] [--json]
      Apply an approved patch to the repository working tree; never pushes.
  rules [--json]
      List built-in rule-based fix rules.
  push
      Always refused: auto-push is disabled.

Options:
  --file <path>             Log/alert input file
  --repo <path>             Git repository root (default: current directory)
  --out <path>              Write JSON artifact to a file
  --approver <id>           Human approver identifier (required for approve)
  --approval <path>         Approval record JSON file (required for apply)
  --audit-file <path>       Override the audit JSONL path
  --worktree-root <dir>     Parent directory for isolated worktrees
  --burst-window-ms <n>     Burst dedupe window in ms (default: 60000)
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

function writeJson(value: unknown, outFile?: string): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (outFile) return writeFile(outFile, text, "utf8");
  stdout.write(text);
  return Promise.resolve();
}

function emitError(message: string, json: boolean): number {
  if (json) {
    stdout.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
  } else {
    stderr.write(`[dirgha monitor] ${message}\n`);
  }
  return 1;
}

export const monitorSubcommand: Subcommand = {
  name: "monitor",
  description:
    "On-call monitor: log triage, redaction, root-cause grouping, approval-gated draft fixes",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    const sub = positionals[0];
    const asJson = flags.json === true;

    if (!sub || sub === "help" || flags.help || flags.h) {
      printHelp();
      return 0;
    }

    if (sub === "push") {
      const res = pushFix();
      if (asJson) {
        stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        stderr.write(`[dirgha monitor] ${res.reason}\n`);
      }
      return 1;
    }

    if (sub === "rules") {
      const rules = FIX_RULES.map((rule) => ({
        id: rule.id,
        title: rule.title,
        description: rule.description,
        file: rule.file,
        verification: rule.verify?.display ?? null,
      }));
      if (asJson) {
        stdout.write(`${JSON.stringify({ rules }, null, 2)}\n`);
      } else {
        for (const rule of rules) {
          stdout.write(
            `${rule.id}  ${rule.file}  ${rule.title}${rule.verification ? `  [${rule.verification}]` : ""}\n`,
          );
        }
      }
      return 0;
    }

    if (sub === "triage") {
      const file = flagString(flags, "file") ?? positionals[1];
      if (!file) return emitError("triage requires --file <log>", asJson);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (err) {
        return emitError(
          `cannot read log file: ${err instanceof Error ? err.message : String(err)}`,
          asJson,
        );
      }
      const rawWindow = flagString(flags, "burst-window-ms");
      let burstWindowMs: number | undefined;
      if (rawWindow !== undefined) {
        const parsed = Number.parseInt(rawWindow, 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          return emitError("--burst-window-ms must be a positive integer", asJson);
        }
        burstWindowMs = parsed;
      }
      const report = triageLogs(text, {
        source: file,
        ...(burstWindowMs !== undefined ? { burstWindowMs } : {}),
      });
      if (asJson) {
        stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return 0;
      }
      stdout.write(
        `status: ${report.status}\n` +
          `events: ${report.input.parsedEvents} (json ${report.input.jsonLines}, plain ${report.input.plainLines}, stack ${report.input.stackEvents}) · unparseable ${report.input.unparseable}\n` +
          `root causes: ${report.summary.groups} · occurrences ${report.summary.occurrences} · bursts ${report.summary.bursts} · suppressed ${report.summary.suppressedDuplicates}\n`,
      );
      for (const group of report.groups) {
        stdout.write(
          `\n[${group.severity}] ${group.rootCause}\n` +
            `  fingerprint: ${group.fingerprint}\n` +
            `  occurrences: ${group.occurrenceCount} · bursts: ${group.burstCount} · suppressed: ${group.suppressedDuplicates}\n` +
            `  first: ${group.firstSeen ?? "unknown"} · last: ${group.lastSeen ?? "unknown"}\n`,
        );
      }
      for (const warning of report.warnings) {
        stdout.write(`\nwarning: ${warning}\n`);
      }
      return 0;
    }

    if (sub === "propose") {
      const file = flagString(flags, "file");
      if (!file) return emitError("propose requires --file <log>", asJson);
      const repoPath = flagString(flags, "repo") ?? ctx.cwd;
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (err) {
        return emitError(
          `cannot read log file: ${err instanceof Error ? err.message : String(err)}`,
          asJson,
        );
      }
      const triage = triageLogs(text, { source: file });
      const outFile = flagString(flags, "out");
      try {
        const artifact = await proposeFixes(triage, {
          repoPath,
          worktreeRoot: flagString(flags, "worktree-root"),
          auditFile: flagString(flags, "audit-file"),
        });
        if (outFile) await writeJson(artifact, outFile);
        if (asJson) {
          if (!outFile) stdout.write(`${JSON.stringify(artifact, null, 2)}\n`);
          return 0;
        }
        stdout.write(
          `proposals: ${artifact.proposals.length} · unmatched: ${artifact.unmatched.length}\n`,
        );
        for (const p of artifact.proposals) {
          stdout.write(
            `  ${p.id}: ${p.title} [${p.state}, verify ${p.verification.status}] branch ${p.branch}\n`,
          );
        }
        for (const u of artifact.unmatched) {
          stdout.write(
            `  ${u.fingerprint}: ${u.message} — ${u.rootCause}\n`,
          );
        }
        if (outFile) stdout.write(`artifact written to ${outFile}\n`);
        return 0;
      } catch (err) {
        return emitError(
          err instanceof Error ? err.message : String(err),
          asJson,
        );
      }
    }

    if (sub === "approve") {
      const proposalPath = positionals[1];
      if (!proposalPath) {
        return emitError("approve requires <proposal.json>", asJson);
      }
      const approver = flagString(flags, "approver");
      if (!approver) return emitError("approve requires --approver <id>", asJson);
      const decisionRaw = flagString(flags, "decision") ?? "approved";
      if (decisionRaw !== "approved" && decisionRaw !== "denied") {
        return emitError("--decision must be approved or denied", asJson);
      }
      try {
        const proposal = await readProposalArtifact(proposalPath);
        const approval = createApprovalRecord(proposal, {
          approver,
          decision: decisionRaw,
          note: flagString(flags, "note"),
        });
        const outFile = flagString(flags, "out");
        if (outFile) await writeJson(approval, outFile);
        if (asJson) {
          if (!outFile) stdout.write(`${JSON.stringify(approval, null, 2)}\n`);
          return 0;
        }
        stdout.write(
          `approval ${approval.decision} for ${approval.proposalId} by ${approval.approver} (patch ${approval.patchSha256.slice(0, 12)})\n`,
        );
        if (outFile) stdout.write(`approval written to ${outFile}\n`);
        return 0;
      } catch (err) {
        return emitError(
          err instanceof Error ? err.message : String(err),
          asJson,
        );
      }
    }

    if (sub === "apply") {
      const proposalPath = positionals[1];
      if (!proposalPath) {
        return emitError("apply requires <proposal.json>", asJson);
      }
      const approvalPath = flagString(flags, "approval");
      if (!approvalPath) {
        return emitError("apply requires --approval <file>", asJson);
      }
      try {
        const proposal = await readProposalArtifact(proposalPath);
        let approval: FixApproval | null = null;
        try {
          approval = JSON.parse(await readFile(approvalPath, "utf8")) as FixApproval;
        } catch (err) {
          return emitError(
            `cannot read approval record: ${err instanceof Error ? err.message : String(err)}`,
            asJson,
          );
        }
        const result = await applyApprovedFix(proposal, approval, {
          repoPath: flagString(flags, "repo"),
          auditFile: flagString(flags, "audit-file"),
        });
        if (asJson) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else if (result.applied) {
          stdout.write(
            `applied ${result.proposalId} (${(result.files ?? []).join(", ")}); pushed: no\n`,
          );
        } else {
          stderr.write(
            `[dirgha monitor] apply refused: ${result.reason ?? "unknown"}\n`,
          );
        }
        return result.applied ? 0 : 1;
      } catch (err) {
        return emitError(
          err instanceof Error ? err.message : String(err),
          asJson,
        );
      }
    }

    return emitError(`unknown monitor command "${sub}" (try --help)`, asJson);
  },
};

/**
 * `dirgha release <plan|approve|execute>` — Release & Migration Captain.
 *
 * `plan` is a read-only dry-run: next version, changelog entries, dependency
 * and API migration checklists, risk flags and a rollout checklist with
 * gated vs automatic steps. `approve` records a local digest-bound approval
 * for one consequential step. `execute` checks a step: gated steps are
 * blocked without a matching, unexpired approval and never auto-execute.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import { createAuditLog } from "../../safety/audit-log.js";
import {
  RELEASE_ACTIONS,
  ReleaseApprovalError,
  ReleasePlanError,
  appendReleaseApproval,
  createReleaseApprovalRecord,
  executeReleaseStep,
  loadReleaseApprovalsFromFile,
  planRelease,
  readReleaseApprovals,
  writeSingleApprovalFile,
  type ReleaseAction,
  type ReleasePlan,
} from "../../release/index.js";

const HELP = `Usage: dirgha release <plan|approve|execute> [options]

Commands:
  plan --repo <path> [--release-version <x.y.z>] [--json]
      Dry-run release plan: next version suggestion, changelog entries,
      dependency/API migration checklist, risk flags and rollout steps
      marked gated or automatic. Read-only; never tags, pushes or publishes.
  approve --repo <path> --action <tag|push|publish|deploy> --target <t> --release-version <v> --approver <id> [--ttl <sec>] [--note <text>] [--out <file>] [--json]
      Record a local, digest-bound approval for one gated release action.
  execute --repo <path> --step <id> [--approval-file <file>] [--audit-dir <dir>] [--json]
      Check one rollout step. Gated steps are blocked without a matching,
      unexpired approval and return a dry-run result when approved; no tag,
      push, publish or deploy is executed.

Options:
  --repo <path>            Repository path (default: current directory).
  --release-version <v>    Explicit semver override for plan/approval.
  --action <action>        Gated action: tag, push, publish or deploy.
  --target <target>        Exact approval target (tag name, refspec, package@version, deploy target).
  --approver <id>          Human approver identity recorded on the approval.
  --ttl <seconds>          Approval lifetime (default 900, max 3600).
  --step <id>              Rollout step id from the plan.
  --approval-file <file>   Approval store or single-record file to verify.
  --out <file>             Write a single approval record to this file.
  --audit-dir <dir>        Override audit log directory.
  --json                   Print machine-readable JSON.
  --help, -h               Show this help.

Exit codes: 0 ok; 1 plan/approval error; 2 usage error; 3 step blocked.
`;

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseTtl(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new ReleaseApprovalError("--ttl must be a positive integer number of seconds");
  }
  return Number.parseInt(value, 10);
}

function renderPlanHuman(plan: ReleasePlan): string {
  const lines: string[] = [];
  lines.push(`Release plan (dry run) — ${plan.repoPath}`);
  lines.push(`Head: ${plan.headRef}  Base: ${plan.baseRef ?? "none"} (${plan.baseVersion})`);
  lines.push(
    `Next version: ${plan.version.next} (${plan.version.bump}, source=${plan.version.source}) — ${plan.version.reasons.join("; ")}`,
  );
  lines.push(`Commits since base: ${plan.commits.length}`);
  lines.push(`Changelog (${plan.changelog.exists ? "CHANGELOG.md present" : "CHANGELOG.md missing"}):`);
  for (const line of plan.changelog.rendered.trimEnd().split("\n")) lines.push(`  ${line}`);
  lines.push("Migration checklist:");
  for (const item of [...plan.migration.dependencies, ...plan.migration.api]) {
    lines.push(`  - [${item.area}/${item.status}] ${item.description}`);
  }
  lines.push(`Risk flags (${plan.risks.length}):`);
  if (plan.risks.length === 0) lines.push("  - none");
  for (const risk of plan.risks) {
    lines.push(`  - [${risk.severity}] ${risk.id}: ${risk.title} — ${risk.detail}`);
  }
  lines.push("Rollout steps:");
  for (const step of plan.steps) {
    const gate = step.gated ? `gated:${step.action ?? "unknown"}` : "automatic";
    lines.push(`  - [${gate}] ${step.id}: ${step.command}`);
  }
  return `${lines.join("\n")}\n`;
}

async function runPlan(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const repoFlag = stringFlag(flags, "repo") ?? ".";
  const repoPath = resolve(ctx.cwd, repoFlag);
  const explicitVersion = stringFlag(flags, "release-version");
  const plan = planRelease({ repoPath, ...(explicitVersion ? { explicitVersion } : {}) });
  if (flags.json === true) stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  else stdout.write(renderPlanHuman(plan));
  return 0;
}

async function runApprove(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const repoFlag = stringFlag(flags, "repo");
  const action = stringFlag(flags, "action");
  const target = stringFlag(flags, "target");
  const version = stringFlag(flags, "release-version");
  const approvedBy = stringFlag(flags, "approver");
  if (!repoFlag || !action || !target || !version || !approvedBy) {
    stderr.write(
      "dirgha release approve requires --repo, --action, --target, --release-version and --approver\n",
    );
    return 2;
  }
  if (!(RELEASE_ACTIONS as readonly string[]).includes(action)) {
    stderr.write(`Unknown --action "${action}". Expected one of: ${RELEASE_ACTIONS.join(", ")}\n`);
    return 2;
  }
  const repoPath = resolve(ctx.cwd, repoFlag);
  if (!existsSync(repoPath)) {
    stderr.write(`Repository path does not exist: ${repoPath}\n`);
    return 2;
  }
  const ttlSeconds = parseTtl(stringFlag(flags, "ttl"));
  const note = stringFlag(flags, "note");
  const record = createReleaseApprovalRecord({
    action: action as ReleaseAction,
    target,
    version,
    repoPath,
    approvedBy,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    ...(note !== undefined ? { note } : {}),
  });
  const outFlag = stringFlag(flags, "out");
  if (outFlag) await writeSingleApprovalFile(resolve(ctx.cwd, outFlag), record);
  else await appendReleaseApproval(repoPath, record);

  const auditDir = stringFlag(flags, "audit-dir");
  const audit = createAuditLog(auditDir ? { directory: resolve(ctx.cwd, auditDir) } : {});
  await audit.record("release", {
    event: "release.approval.created",
    approvalId: record.id,
    action: record.action,
    target: record.target,
    version: record.version,
    repoPath: record.repoPath,
    approvedBy: record.approvedBy,
    expiresAt: record.expiresAt,
    actionDigest: record.actionDigest,
  });

  if (flags.json === true) {
    stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  } else {
    stdout.write(
      `Approval ${record.id} recorded for ${record.action} ${record.target} (v${record.version}) by ${record.approvedBy}; expires ${record.expiresAt}.\n`,
    );
  }
  return 0;
}

async function runExecute(
  flags: Record<string, string | boolean>,
  ctx: SubcommandCtx,
): Promise<number> {
  const repoFlag = stringFlag(flags, "repo") ?? ".";
  const stepId = stringFlag(flags, "step");
  if (!stepId) {
    stderr.write("dirgha release execute requires --step <id>\n");
    return 2;
  }
  const repoPath = resolve(ctx.cwd, repoFlag);
  const explicitVersion = stringFlag(flags, "release-version");
  const plan = planRelease({ repoPath, ...(explicitVersion ? { explicitVersion } : {}) });
  if (!plan.steps.some((step) => step.id === stepId)) {
    stderr.write(
      `Unknown release step "${stepId}". Available: ${plan.steps.map((step) => step.id).join(", ")}\n`,
    );
    return 2;
  }
  const approvalFileFlag = stringFlag(flags, "approval-file");
  const approvals = approvalFileFlag
    ? await loadReleaseApprovalsFromFile(resolve(ctx.cwd, approvalFileFlag))
    : await readReleaseApprovals(repoPath);
  const auditDir = stringFlag(flags, "audit-dir");
  const audit = createAuditLog(auditDir ? { directory: resolve(ctx.cwd, auditDir) } : {});
  const result = await executeReleaseStep({
    plan,
    stepId,
    approvals,
    audit,
  });
  if (flags.json === true) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.status === "blocked") {
    stdout.write(
      `[blocked] ${result.stepId} (${result.reason}): ${result.command}\n`,
    );
  } else {
    stdout.write(
      `[${result.status}] ${result.stepId}${result.approvalId ? ` (approval ${result.approvalId})` : ""}: ${result.command}\n`,
    );
  }
  return result.allowed ? 0 : 3;
}

export const releaseSubcommand: Subcommand = {
  name: "release",
  description:
    "Release & Migration Captain: dry-run release plan, risk flags and approval-gated steps",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseFlags(argv);
    const { flags, positionals } = parsed;
    const command = positionals[0];
    if (!command || command === "help" || flags.help === true || flags.h === true) {
      stdout.write(HELP);
      return 0;
    }
    if (parsed.unknownFlags.length > 0) {
      stderr.write(`Unknown option(s): ${parsed.unknownFlags.map((flag) => `--${flag}`).join(", ")}\n`);
      return 2;
    }
    if (positionals.length > 1) {
      stderr.write(`Unexpected argument: ${positionals[1]}\n`);
      return 2;
    }
    try {
      switch (command) {
        case "plan":
          return await runPlan(flags, ctx);
        case "approve":
          return await runApprove(flags, ctx);
        case "execute":
          return await runExecute(flags, ctx);
        default:
          stderr.write(`Unknown release command "${command}". Expected plan, approve or execute.\n`);
          return 2;
      }
    } catch (error) {
      if (error instanceof ReleasePlanError || error instanceof ReleaseApprovalError) {
        stderr.write(`${error.message}\n`);
        return 1;
      }
      throw error;
    }
  },
};

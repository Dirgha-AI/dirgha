/**
 * Rule-based draft fix proposals staged in an isolated git worktree, with an
 * explicit approval record required before applying. Auto-push is never
 * performed; the git helper only permits an explicit read/stage/apply
 * allowlist and rejects `push` and remote-mutating commands.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { appendAudit } from "../audit/writer.js";
import { redactText, truncate } from "./redact.js";
import type {
  ApplyResult,
  FixApproval,
  FixProposal,
  ProposalArtifact,
  PushResult,
  RootCauseGroup,
  TriageReport,
  UnmatchedDiagnosis,
  VerificationResult,
} from "./types.js";

const pexec = promisify(execFile);

export interface FixRule {
  id: string;
  description: string;
  title: string;
  match: {
    errorPattern: RegExp;
    errorType?: string;
  };
  /** Repo-relative file the rule edits. */
  file: string;
  /** Exact source snippet that must appear exactly once before editing. */
  expected: string;
  replacement: string;
  verify?: {
    display: string;
    args: string[];
  };
}

export const FIX_RULES: readonly FixRule[] = [
  {
    id: "js-undefined-retry-delay",
    description: "Default retry delay when the retry config block is missing.",
    title: "Guard missing retry config in src/retry.js",
    match: {
      errorPattern: /Cannot read properties of undefined \(reading 'delayMs'\)/,
      errorType: "TypeError",
    },
    file: "src/retry.js",
    expected: "  const delay = cfg.retry.delayMs;",
    replacement: "  const delay = cfg.retry?.delayMs ?? 1000;",
    verify: {
      display: "node test/retry.test.js",
      args: ["test/retry.test.js"],
    },
  },
  {
    id: "js-null-body-trim",
    description: "Treat a missing response body as an empty string before trim().",
    title: "Guard null response body in src/client.js",
    match: {
      errorPattern: /Cannot read properties of null \(reading 'trim'\)/,
      errorType: "TypeError",
    },
    file: "src/client.js",
    expected: "  return res.body.trim();",
    replacement: '  return (res.body ?? "").trim();',
    verify: {
      display: "node test/client.test.js",
      args: ["test/client.test.js"],
    },
  },
];

/** Git subcommands the monitor may execute. `push` is deliberately absent. */
export const MONITOR_GIT_ALLOWLIST: ReadonlySet<string> = new Set([
  "worktree",
  "diff",
  "apply",
  "rev-parse",
  "status",
  "ls-files",
]);

export function isGitCommandAllowed(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  return MONITOR_GIT_ALLOWLIST.has(args[0]);
}

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  if (!isGitCommandAllowed(args)) {
    throw new Error(`monitor: git command not allowed: ${args[0] ?? "(empty)"}`);
  }
  const { stdout, stderr } = await pexec("git", args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout), stderr: String(stderr) };
}

function runGitWithInput(
  args: string[],
  cwd: string,
  input: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!isGitCommandAllowed(args)) {
    return Promise.reject(
      new Error(`monitor: git command not allowed: ${args[0] ?? "(empty)"}`),
    );
  }
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }, 20_000);
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({
        code: -1,
        stdout: "",
        stderr: "failed to spawn git",
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    child.stdin.end(input, "utf8");
  });
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function redactedAuditSummary(text: string): string {
  return truncate(redactText(text).text, 300);
}

interface AuditRecord {
  kind: string;
  actor?: string;
  summary?: string;
  [key: string]: unknown;
}

async function recordAudit(
  record: AuditRecord,
  auditFile?: string,
  now?: Date,
): Promise<void> {
  const entry: AuditRecord = {
    ...record,
    actor: record.actor ?? "dirgha-monitor",
    summary: record.summary ? redactedAuditSummary(record.summary) : undefined,
  };
  if (auditFile) {
    const target = resolve(auditFile);
    await mkdir(dirname(target), { recursive: true });
    const line = { ts: (now ?? new Date()).toISOString(), ...entry };
    const { appendFile } = await import("node:fs/promises");
    await appendFile(target, `${JSON.stringify(line)}\n`, "utf8");
    return;
  }
  await appendAudit(entry);
}

export function matchRuleForGroup(
  group: RootCauseGroup,
  rules: readonly FixRule[] = FIX_RULES,
): FixRule | undefined {
  for (const rule of rules) {
    if (rule.match.errorType && group.errorType) {
      if (rule.match.errorType.toLowerCase() !== group.errorType.toLowerCase()) continue;
    }
    const target = `${group.sampleMessage}\n${group.rootCause}`;
    if (!rule.match.errorPattern.test(target)) continue;
    if (group.stackExcerpt) {
      const fileBase = basename(rule.file);
      if (
        !group.stackExcerpt.includes(rule.file) &&
        !group.stackExcerpt.includes(fileBase)
      ) {
        continue;
      }
    }
    return rule;
  }
  return undefined;
}

export interface ProposeOptions {
  repoPath: string;
  worktreeRoot?: string;
  auditFile?: string;
  now?: Date;
}

function proposalIdFor(rule: FixRule, fingerprint: string): string {
  return `fix_${rule.id.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}_${fingerprint}`;
}

function buildProposalBody(
  rule: FixRule,
  group: RootCauseGroup,
  verification: VerificationResult,
): string {
  return [
    `Root cause: ${group.rootCause}`,
    `Fingerprint: ${group.fingerprint}`,
    `Rule: ${rule.id} — ${rule.description}`,
    `Occurrences: ${group.occurrenceCount} across ${group.burstCount} burst(s)`,
    `Redacted sample: ${truncate(group.sampleMessage, 200)}`,
    "",
    "This is a draft fix staged in an isolated git worktree.",
    `Verification: ${verification.status} (${verification.command || "none"})`,
    "No push is performed. Applying requires an approval record bound to this patch SHA-256.",
  ].join("\n");
}

async function verifyInWorktree(
  rule: FixRule,
  worktreePath: string,
): Promise<VerificationResult> {
  if (!rule.verify) {
    return {
      status: "skipped",
      command: "",
      exitCode: null,
      output: "no verification command configured for rule",
    };
  }
  try {
    const { stdout, stderr } = await pexec(process.execPath, rule.verify.args, {
      cwd: worktreePath,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    const output = truncate(
      redactText(`${stdout}${stderr}`).text.trim(),
      1000,
    );
    return {
      status: "passed",
      command: rule.verify.display,
      exitCode: 0,
      output,
    };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const raw = `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`;
    return {
      status: "failed",
      command: rule.verify.display,
      exitCode: typeof e.code === "number" ? e.code : 1,
      output: truncate(redactText(raw).text.trim(), 1000),
    };
  }
}

async function stageRuleFix(
  rule: FixRule,
  group: RootCauseGroup,
  repoRoot: string,
  baseCommit: string,
  options: ProposeOptions,
): Promise<
  | { kind: "proposal"; proposal: FixProposal }
  | { kind: "not_applicable"; detail: string }
> {
  const proposalId = proposalIdFor(rule, group.fingerprint);
  const branch = `monitor/fix-${group.fingerprint}`;
  const worktreePath = options.worktreeRoot
    ? resolve(options.worktreeRoot, proposalId)
    : join(
        tmpdir(),
        "dirgha-monitor-worktrees",
        sha256(resolve(repoRoot)).slice(0, 10),
        proposalId,
      );
  await mkdir(dirname(worktreePath), { recursive: true });

  await runGit(["worktree", "add", "-b", branch, worktreePath, "HEAD"], repoRoot);

  const targetPath = join(worktreePath, rule.file);
  let source: string;
  try {
    source = await readFile(targetPath, "utf8");
  } catch {
    return {
      kind: "not_applicable",
      detail: `rule ${rule.id} matched but ${rule.file} is missing from the repository`,
    };
  }

  const first = source.indexOf(rule.expected);
  const second = first >= 0 ? source.indexOf(rule.expected, first + rule.expected.length) : -1;
  if (first < 0 || second >= 0) {
    return {
      kind: "not_applicable",
      detail:
        first < 0
          ? `rule ${rule.id} matched but the expected source pattern was not found in ${rule.file}`
          : `rule ${rule.id} matched but the expected source pattern appears more than once in ${rule.file}`,
    };
  }

  const updated =
    source.slice(0, first) +
    rule.replacement +
    source.slice(first + rule.expected.length);
  await writeFile(targetPath, updated, "utf8");

  const diff = await runGit(
    ["diff", "--no-ext-diff", "--unified=3", "--", rule.file],
    worktreePath,
  );
  const patch = diff.stdout;
  if (!patch.trim()) {
    return {
      kind: "not_applicable",
      detail: `rule ${rule.id} produced no diff for ${rule.file}`,
    };
  }
  const patchSha256 = sha256(patch);
  const verification = await verifyInWorktree(rule, worktreePath);
  const state: FixProposal["state"] =
    verification.status === "passed"
      ? "draft_awaiting_approval"
      : verification.status === "skipped"
        ? "draft_unverified"
        : "draft_rejected_verification_failed";

  const proposal: FixProposal = {
    schemaVersion: 1,
    kind: "dirgha.monitor.fix-proposal.v1",
    id: proposalId,
    ruleId: rule.id,
    fingerprint: group.fingerprint,
    rootCause: group.rootCause,
    severity: group.severity,
    title: rule.title,
    body: buildProposalBody(rule, group, verification),
    repoRoot: resolve(repoRoot),
    branch,
    baseCommit,
    worktreePath,
    changedFiles: [rule.file],
    patch,
    patchSha256,
    verification,
    state,
    push: {
      allowed: false,
      reason: "auto-push is disabled; apply requires an approval record and push stays manual",
    },
  };
  return { kind: "proposal", proposal };
}

/**
 * Turn triage groups into draft fix proposals. Groups with no matching rule
 * (or a rule whose expected source no longer matches) are reported honestly
 * as diagnosis-only, never as a fake fix.
 */
export async function proposeFixes(
  triage: TriageReport,
  options: ProposeOptions,
): Promise<ProposalArtifact> {
  const repoInput = resolve(options.repoPath);
  const top = await runGit(["rev-parse", "--show-toplevel"], repoInput);
  const repoRoot = top.stdout.trim();
  if (!repoRoot) throw new Error("monitor: not inside a git repository");
  const head = await runGit(["rev-parse", "HEAD"], repoRoot);
  const baseCommit = head.stdout.trim();

  const proposals: FixProposal[] = [];
  const unmatched: UnmatchedDiagnosis[] = [];

  for (const group of triage.groups) {
    const rule = matchRuleForGroup(group);
    if (!rule) {
      unmatched.push({
        fingerprint: group.fingerprint,
        rootCause: group.rootCause,
        severity: group.severity,
        occurrenceCount: group.occurrenceCount,
        status: "no_automated_fix",
        message: "no automated fix; diagnosis only",
      });
      continue;
    }

    const staged = await stageRuleFix(rule, group, repoRoot, baseCommit, options);
    if (staged.kind === "not_applicable") {
      unmatched.push({
        fingerprint: group.fingerprint,
        rootCause: group.rootCause,
        severity: group.severity,
        occurrenceCount: group.occurrenceCount,
        status: "no_automated_fix",
        message: "no automated fix; diagnosis only",
        detail: staged.detail,
      });
      continue;
    }

    const proposal = staged.proposal;
    proposals.push(proposal);
    await recordAudit(
      {
        kind: "monitor.fix.proposed",
        summary: `proposed ${proposal.id}: ${proposal.title}`,
        proposalId: proposal.id,
        fingerprint: proposal.fingerprint,
        ruleId: proposal.ruleId,
        patchSha256: proposal.patchSha256,
        verification: proposal.verification.status,
        state: proposal.state,
        pushed: false,
      },
      options.auditFile,
      options.now,
    );
  }

  return {
    schemaVersion: 1,
    kind: "dirgha.monitor.proposals.v1",
    baseCommit,
    triage: {
      groups: triage.summary.groups,
      occurrences: triage.summary.occurrences,
      bursts: triage.summary.bursts,
      suppressedDuplicates: triage.summary.suppressedDuplicates,
    },
    proposals,
    unmatched,
  };
}

export interface CreateApprovalOptions {
  approver: string;
  decision?: "approved" | "denied";
  note?: string;
  now?: Date;
}

export function createApprovalRecord(
  proposal: FixProposal,
  options: CreateApprovalOptions,
): FixApproval {
  if (proposal.kind !== "dirgha.monitor.fix-proposal.v1") {
    throw new Error("monitor: not a fix proposal artifact");
  }
  const approver = options.approver.trim();
  if (!approver) throw new Error("monitor: approver is required");
  const decision = options.decision ?? "approved";
  if (
    decision === "approved" &&
    (proposal.state !== "draft_awaiting_approval" ||
      proposal.verification.status !== "passed")
  ) {
    throw new Error(
      `monitor: proposal is not approvable (state=${proposal.state}, verification=${proposal.verification.status})`,
    );
  }
  const record: FixApproval = {
    schemaVersion: 1,
    kind: "dirgha.monitor.fix-approval.v1",
    proposalId: proposal.id,
    patchSha256: proposal.patchSha256,
    approver,
    decision,
    approvedAt: (options.now ?? new Date()).toISOString(),
  };
  if (options.note) {
    record.note = truncate(redactText(options.note).text, 300);
  }
  return record;
}

export function verifyApproval(
  proposal: FixProposal,
  approval: FixApproval | null | undefined,
): { ok: boolean; reason?: string } {
  if (!approval) return { ok: false, reason: "approval_required" };
  if (approval.kind !== "dirgha.monitor.fix-approval.v1") {
    return { ok: false, reason: "approval_kind_mismatch" };
  }
  if (!approval.approver || !approval.approver.trim()) {
    return { ok: false, reason: "approval_missing_approver" };
  }
  if (approval.proposalId !== proposal.id) {
    return { ok: false, reason: "approval_proposal_mismatch" };
  }
  if (approval.patchSha256 !== proposal.patchSha256) {
    return { ok: false, reason: "approval_patch_mismatch" };
  }
  if (approval.decision !== "approved") {
    return { ok: false, reason: "approval_denied" };
  }
  if (proposal.verification.status !== "passed") {
    return { ok: false, reason: "proposal_verification_not_passed" };
  }
  if (proposal.state !== "draft_awaiting_approval") {
    return { ok: false, reason: `proposal_state_${proposal.state}` };
  }
  return { ok: true };
}

function isSafeRelativePath(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  if (path.includes("\0")) return false;
  const parts = path.replace(/\\/g, "/").split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

export interface ApplyOptions {
  repoPath?: string;
  auditFile?: string;
  now?: Date;
}

/**
 * Apply a staged proposal to a repository working tree only after an approval
 * record bound to the exact proposal id and patch hash verifies. Never pushes.
 */
export async function applyApprovedFix(
  proposal: FixProposal,
  approval: FixApproval | null | undefined,
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  const audit = async (
    kind: string,
    summary: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    await recordAudit(
      {
        kind,
        summary,
        proposalId: proposal.id,
        patchSha256: proposal.patchSha256,
        approver: approval?.approver,
        pushed: false,
        ...extra,
      },
      options.auditFile,
      options.now,
    );
  };

  if (proposal.kind !== "dirgha.monitor.fix-proposal.v1") {
    return { applied: false, pushed: false, reason: "proposal_kind_mismatch" };
  }
  const verdict = verifyApproval(proposal, approval);
  if (!verdict.ok) {
    await audit("monitor.fix.apply_refused", `refused apply: ${verdict.reason}`);
    return {
      applied: false,
      pushed: false,
      reason: verdict.reason,
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }
  if (sha256(proposal.patch) !== proposal.patchSha256) {
    await audit("monitor.fix.apply_refused", "refused apply: patch_integrity_failed");
    return {
      applied: false,
      pushed: false,
      reason: "patch_integrity_failed",
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }
  if (
    !Array.isArray(proposal.changedFiles) ||
    proposal.changedFiles.length === 0 ||
    !proposal.changedFiles.every(isSafeRelativePath)
  ) {
    await audit("monitor.fix.apply_refused", "refused apply: unsafe_changed_files");
    return {
      applied: false,
      pushed: false,
      reason: "unsafe_changed_files",
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }

  const repoPath = resolve(options.repoPath ?? proposal.repoRoot);
  let repoRoot: string;
  try {
    const top = await runGit(["rev-parse", "--show-toplevel"], repoPath);
    repoRoot = top.stdout.trim();
  } catch {
    await audit("monitor.fix.apply_refused", "refused apply: not_a_git_repository");
    return {
      applied: false,
      pushed: false,
      reason: "not_a_git_repository",
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }

  const check = await runGitWithInput(
    ["apply", "--check", "--whitespace=nowarn", "-"],
    repoRoot,
    proposal.patch,
  );
  if (check.code !== 0) {
    const detail = truncate(redactText(check.stderr.trim()).text, 200);
    await audit(
      "monitor.fix.apply_refused",
      `refused apply: git_apply_check_failed${detail ? ` (${detail})` : ""}`,
    );
    return {
      applied: false,
      pushed: false,
      reason: "git_apply_check_failed",
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }

  const applied = await runGitWithInput(
    ["apply", "--whitespace=nowarn", "-"],
    repoRoot,
    proposal.patch,
  );
  if (applied.code !== 0) {
    const detail = truncate(redactText(applied.stderr.trim()).text, 200);
    await audit(
      "monitor.fix.apply_refused",
      `refused apply: git_apply_failed${detail ? ` (${detail})` : ""}`,
    );
    return {
      applied: false,
      pushed: false,
      reason: "git_apply_failed",
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }

  const summary = `applied ${proposal.id} (${proposal.ruleId}) approved by ${approval?.approver ?? "unknown"}`;
  await audit("monitor.fix.applied", summary, {
    ruleId: proposal.ruleId,
    files: proposal.changedFiles,
    applied: true,
  });

  return {
    applied: true,
    pushed: false,
    proposalId: proposal.id,
    patchSha256: proposal.patchSha256,
    approver: approval?.approver,
    files: proposal.changedFiles,
    auditEntry: {
      kind: "monitor.fix.applied",
      summary,
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
      approver: approval?.approver,
    },
  };
}

/** Auto-push is intentionally unsupported. Kept as an explicit refusal API. */
export function pushFix(): PushResult {
  return {
    pushed: false,
    reason:
      "auto-push is disabled; monitor never pushes; apply requires explicit human approval and push stays manual",
  };
}

export async function readProposalArtifact(path: string): Promise<FixProposal> {
  const raw = JSON.parse(await readFile(path, "utf8")) as
    | FixProposal
    | ProposalArtifact
    | { proposals?: FixProposal[] };
  if (raw && (raw as FixProposal).kind === "dirgha.monitor.fix-proposal.v1") {
    return raw as FixProposal;
  }
  const proposals = (raw as ProposalArtifact).proposals;
  if (Array.isArray(proposals) && proposals.length === 1) {
    return proposals[0];
  }
  if (Array.isArray(proposals) && proposals.length > 1) {
    throw new Error(
      "monitor: artifact contains multiple proposals; extract one proposal object first",
    );
  }
  throw new Error("monitor: no fix proposal found in artifact");
}

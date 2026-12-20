/**
 * Draft fix proposals for failing Browser QA journeys, staged in isolated git
 * worktrees, with an explicit approval record required before applying.
 *
 * Auto-push is never performed. The git helper only permits an explicit
 * read/stage/apply allowlist and rejects `push` and remote-mutating commands.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { appendAudit } from "../audit/writer.js";
import { sha256Hex } from "./artifacts.js";
import type {
  ApplyResult,
  BrowserQaRun,
  ConsoleEntry,
  FixApproval,
  FixProposal,
  FixVerification,
  PushResult,
} from "./types.js";

const pexec = promisify(execFile);

export interface BrowserQaFixRule {
  id: string;
  journeyId: string;
  failingStepIds: readonly string[];
  description: string;
  title: string;
  errorPattern: RegExp;
  /** Repo-relative file the rule edits. */
  file: string;
  /** Exact source snippet that must appear exactly once before editing. */
  expected: string;
  replacement: string;
}

export const BROWSER_QA_FIX_RULES: readonly BrowserQaFixRule[] = [
  {
    id: "fixture-checkout-total",
    journeyId: "checkout-happy-path",
    failingStepIds: ["assert-order-status", "assert-order-total"],
    description: "Compute checkout total from cart items instead of an unpopulated order summary.",
    title: "Fix checkout total in fixtures/browser-qa/cart.js",
    errorPattern: /Cannot read properties of undefined \(reading 'totals'\)|grandTotalCents/,
    file: "fixtures/browser-qa/cart.js",
    expected: [
      "export function checkoutTotal(items) {",
      "  // Seeded defect: reads an order summary that is never populated.",
      "  const order = undefined;",
      "  return order.totals.grandTotalCents;",
      "}",
    ].join("\n"),
    replacement: [
      "export function checkoutTotal(items) {",
      "  return items.reduce((sum, item) => sum + item.priceCents, 0);",
      "}",
    ].join("\n"),
  },
];

/** Git subcommands the Browser QA loop may execute. `push` is deliberately absent. */
export const BROWSER_QA_GIT_ALLOWLIST: ReadonlySet<string> = new Set([
  "worktree",
  "diff",
  "apply",
  "rev-parse",
  "status",
  "ls-files",
]);

export function isGitCommandAllowed(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  return BROWSER_QA_GIT_ALLOWLIST.has(args[0]);
}

async function runGit(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  if (!isGitCommandAllowed(args)) {
    throw new Error(`browser-qa: git command not allowed: ${args[0] ?? "(empty)"}`);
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
      new Error(`browser-qa: git command not allowed: ${args[0] ?? "(empty)"}`),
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
      resolvePromise({ code: -1, stdout: "", stderr: "failed to spawn git" });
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
    actor: record.actor ?? "dirgha-browser-qa",
    summary: record.summary ? record.summary.slice(0, 300) : undefined,
  };
  if (auditFile) {
    const target = resolve(auditFile);
    await mkdir(dirname(target), { recursive: true });
    const line = { ts: (now ?? new Date()).toISOString(), ...entry };
    await appendFile(target, `${JSON.stringify(line)}\n`, "utf8");
    return;
  }
  await appendAudit(entry);
}

function consoleText(entries: readonly ConsoleEntry[]): string {
  return entries.map((entry) => `${entry.kind}:${entry.level}:${entry.text}`).join("\n");
}

export function matchFixRuleForRun(
  run: Pick<BrowserQaRun, "journeyId" | "failedStepId" | "console"> & {
    failingDetail?: string;
  },
  rules: readonly BrowserQaFixRule[] = BROWSER_QA_FIX_RULES,
): BrowserQaFixRule | undefined {
  const failureText = `${run.failingDetail ?? ""}\n${consoleText(run.console)}`;
  for (const rule of rules) {
    if (rule.journeyId !== run.journeyId) continue;
    if (!run.failedStepId || !rule.failingStepIds.includes(run.failedStepId)) continue;
    if (!rule.errorPattern.test(failureText)) continue;
    return rule;
  }
  return undefined;
}

function proposalIdFor(rule: BrowserQaFixRule): string {
  return `bqfix_${rule.id.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}_${randomBytes(3).toString("hex")}`;
}

function isSafeRelativePath(path: string): boolean {
  if (!path || isAbsolute(path)) return false;
  if (path.includes("\0")) return false;
  const parts = path.replace(/\\/g, "/").split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

async function verifyInWorktree(
  worktreePath: string,
  regressionTestPath: string | undefined,
): Promise<FixVerification> {
  if (!regressionTestPath) {
    return {
      status: "skipped",
      command: "",
      exitCode: null,
      output: "no regression test artifact supplied",
    };
  }
  const command = `node --test ${regressionTestPath}`;
  try {
    const { stdout, stderr } = await pexec(process.execPath, ["--test", regressionTestPath], {
      cwd: worktreePath,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        BROWSER_QA_FIXTURE_DIR: join(worktreePath, "fixtures", "browser-qa"),
      },
    });
    const output = `${stdout}${stderr}`.trim().slice(0, 1000);
    return { status: "passed", command, exitCode: 0, output };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const raw = `${e.stdout ?? ""}${e.stderr ?? ""}${e.message ?? ""}`.trim().slice(0, 1000);
    return {
      status: "failed",
      command,
      exitCode: typeof e.code === "number" ? e.code : 1,
      output: raw,
    };
  }
}

export interface ProposeFixOptions {
  repoPath: string;
  regressionTestPath?: string;
  worktreeRoot?: string;
  auditFile?: string;
  now?: Date;
}

export type ProposeFixResult =
  | { kind: "proposal"; proposal: FixProposal }
  | { kind: "not_applicable"; detail: string };

export async function proposeFix(
  run: Pick<BrowserQaRun, "journeyId" | "failedStepId" | "console" | "evidence">,
  options: ProposeFixOptions,
): Promise<ProposeFixResult> {
  const rule = matchFixRuleForRun({
    journeyId: run.journeyId,
    failedStepId: run.failedStepId,
    console: run.console,
    failingDetail: run.evidence?.detail,
  });
  if (!rule) {
    return {
      kind: "not_applicable",
      detail: "no automated fix rule matched this failing step; evidence and regression test only",
    };
  }

  let repoRoot: string;
  let baseCommit: string;
  try {
    const top = await runGit(["rev-parse", "--show-toplevel"], resolve(options.repoPath));
    repoRoot = top.stdout.trim();
    if (!repoRoot) throw new Error("empty git root");
    const head = await runGit(["rev-parse", "HEAD"], repoRoot);
    baseCommit = head.stdout.trim();
  } catch (err) {
    return {
      kind: "not_applicable",
      detail: `not a git repository for draft fix: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const proposalId = proposalIdFor(rule);
  const branch = `browser-qa/fix-${rule.id}-${proposalId.slice(-6)}`;
  const worktreePath = options.worktreeRoot
    ? resolve(options.worktreeRoot, proposalId)
    : join(
        tmpdir(),
        "dirgha-browser-qa-worktrees",
        sha256Hex(repoRoot).slice(0, 10),
        proposalId,
      );
  await mkdir(dirname(worktreePath), { recursive: true });

  try {
    await runGit(["worktree", "add", "-b", branch, worktreePath, "HEAD"], repoRoot);
  } catch (err) {
    return {
      kind: "not_applicable",
      detail: `could not create isolated worktree: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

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
    source.slice(0, first) + rule.replacement + source.slice(first + rule.expected.length);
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
  const patchSha256 = sha256Hex(patch);
  const verification = await verifyInWorktree(worktreePath, options.regressionTestPath);
  const state: FixProposal["state"] =
    verification.status === "passed"
      ? "draft_awaiting_approval"
      : verification.status === "skipped"
        ? "draft_unverified"
        : "draft_rejected_verification_failed";

  const proposal: FixProposal = {
    schemaVersion: 1,
    kind: "dirgha.browser-qa.fix-proposal.v1",
    id: proposalId,
    ruleId: rule.id,
    journeyId: run.journeyId,
    failingStepId: run.failedStepId ?? "unknown",
    title: rule.title,
    body: [
      `Journey: ${run.journeyId}`,
      `Failing step: ${run.failedStepId ?? "unknown"}`,
      `Rule: ${rule.id} — ${rule.description}`,
      run.evidence?.detail ? `Failure: ${run.evidence.detail}` : "",
      "",
      "This is a draft fix staged in an isolated git worktree.",
      `Verification: ${verification.status} (${verification.command || "none"})`,
      "No push is performed. Applying requires an approval record bound to this patch SHA-256.",
    ]
      .filter((line, index, lines) => line !== "" || index === lines.length - 1)
      .join("\n"),
    repoRoot,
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

  await recordAudit(
    {
      kind: "browser_qa.fix.proposed",
      summary: `proposed ${proposal.id}: ${proposal.title}`,
      proposalId: proposal.id,
      journeyId: proposal.journeyId,
      failingStepId: proposal.failingStepId,
      ruleId: proposal.ruleId,
      patchSha256: proposal.patchSha256,
      verification: proposal.verification.status,
      state: proposal.state,
      pushed: false,
    },
    options.auditFile,
    options.now,
  );

  return { kind: "proposal", proposal };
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
  if (proposal.kind !== "dirgha.browser-qa.fix-proposal.v1") {
    throw new Error("browser-qa: not a fix proposal artifact");
  }
  const approver = options.approver.trim();
  if (!approver) throw new Error("browser-qa: approver is required");
  const decision = options.decision ?? "approved";
  if (
    decision === "approved" &&
    (proposal.state !== "draft_awaiting_approval" ||
      proposal.verification.status !== "passed")
  ) {
    throw new Error(
      `browser-qa: proposal is not approvable (state=${proposal.state}, verification=${proposal.verification.status})`,
    );
  }
  const record: FixApproval = {
    schemaVersion: 1,
    kind: "dirgha.browser-qa.fix-approval.v1",
    proposalId: proposal.id,
    patchSha256: proposal.patchSha256,
    approver,
    decision,
    approvedAt: (options.now ?? new Date()).toISOString(),
  };
  if (options.note) record.note = options.note.slice(0, 300);
  return record;
}

export function verifyApproval(
  proposal: FixProposal,
  approval: FixApproval | null | undefined,
): { ok: boolean; reason?: string } {
  if (!approval) return { ok: false, reason: "approval_required" };
  if (approval.kind !== "dirgha.browser-qa.fix-approval.v1") {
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

  if (proposal.kind !== "dirgha.browser-qa.fix-proposal.v1") {
    return { applied: false, pushed: false, reason: "proposal_kind_mismatch" };
  }
  const verdict = verifyApproval(proposal, approval);
  if (!verdict.ok) {
    await audit("browser_qa.fix.apply_refused", `refused apply: ${verdict.reason}`);
    return {
      applied: false,
      pushed: false,
      reason: verdict.reason,
      proposalId: proposal.id,
      patchSha256: proposal.patchSha256,
    };
  }
  if (sha256Hex(proposal.patch) !== proposal.patchSha256) {
    await audit("browser_qa.fix.apply_refused", "refused apply: patch_integrity_failed");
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
    await audit("browser_qa.fix.apply_refused", "refused apply: unsafe_changed_files");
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
    await audit("browser_qa.fix.apply_refused", "refused apply: not_a_git_repository");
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
    const detail = check.stderr.trim().slice(0, 200);
    await audit(
      "browser_qa.fix.apply_refused",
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
    const detail = applied.stderr.trim().slice(0, 200);
    await audit(
      "browser_qa.fix.apply_refused",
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
  await audit("browser_qa.fix.applied", summary, {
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
      kind: "browser_qa.fix.applied",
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
      "auto-push is disabled; browser-qa never pushes; apply requires explicit human approval and push stays manual",
  };
}

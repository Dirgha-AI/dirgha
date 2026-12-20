/**
 * Approval-gated fixup staging for CI failures.
 *
 * Given a local repository and a failing CI log, the loop:
 *  1. analyzes the log (honest `unknown` when unparseable),
 *  2. creates an isolated temporary git worktree on a new local branch,
 *  3. runs a deterministic rule-based or scripted fixer inside that worktree,
 *  4. commits the fixup locally and records the diff + diagnosis,
 *  5. opens a pending approval record.
 *
 * Nothing is ever pushed. Every git call goes through an allowlist that omits
 * push/fetch/pull/remote/clone; applying a fixup additionally requires an
 * approved record bound to the exact fixup id, branch, commit and diff digest.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { analyzeCiLog } from "./analyze.js";
import { createFixContext, ruleBasedFixer } from "./fixer.js";
import {
  TRIAGE_APPROVAL_ACTION,
  type ApplyFixupInput,
  type ApplyFixupResult,
  type StageFixupInput,
  type StageFixupResult,
  type StagedFixup,
  type TriageAnalysis,
  type TriageApprovalRecord,
  type TriageAuditEntry,
} from "./types.js";

const pexec = promisify(execFile);

/**
 * Local-only git subcommands the triage loop is allowed to invoke. Network and
 * history-rewriting verbs (push, fetch, pull, clone, remote, ls-remote, reset,
 * clean, submodule) are deliberately absent.
 */
export const TRIAGE_ALLOWED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "rev-parse",
  "worktree",
  "branch",
  "add",
  "commit",
  "diff",
  "status",
  "ls-files",
  "merge",
]);

export class TriageGitError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TriageGitError";
    this.code = code;
  }
}

export interface TriageGitOptions {
  env?: NodeJS.ProcessEnv;
  allowFailure?: boolean;
}

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...extra,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
    GIT_SSH_COMMAND: "false",
    LC_ALL: "C",
  };
}

function gitSubcommand(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) return null;
    return arg;
  }
  return null;
}

/**
 * Run one allowlisted local git command. Rejects any network or non-allowlisted
 * subcommand before spawning anything.
 */
export async function runTriageGit(
  cwd: string,
  args: string[],
  options: TriageGitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const sub = gitSubcommand(args);
  if (!sub || !TRIAGE_ALLOWED_GIT_SUBCOMMANDS.has(sub)) {
    throw new TriageGitError(
      "git_command_not_allowed",
      `triage: refusing non-local or unsupported git command: ${sub ?? args.join(" ")}`,
    );
  }
  try {
    const { stdout, stderr } = await pexec("git", args, {
      cwd,
      env: gitEnv(options.env),
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    if (options.allowFailure) return { stdout: "", stderr: String(error) };
    const err = error as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const detail = String(err.stderr ?? err.stdout ?? err.message ?? "git failed").trim();
    throw new TriageGitError("git_command_failed", `git ${sub} failed: ${detail.slice(0, 500)}`);
  }
}

export function defaultTriageAuditPath(): string {
  return join(homedir(), ".dirgha", "audit", "triage.jsonl");
}

export async function appendTriageAudit(
  auditPath: string,
  entry: { kind: string; ts?: string; actor?: string; summary?: string; [key: string]: unknown },
): Promise<void> {
  const { mkdir, appendFile } = await import("node:fs/promises");
  await mkdir(dirname(auditPath), { recursive: true });
  const record: TriageAuditEntry = {
    ts: entry.ts ?? new Date().toISOString(),
    ...entry,
  };
  await appendFile(auditPath, `${JSON.stringify(record)}\n`, "utf8");
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function fixupApprovalId(
  meta: Pick<StagedFixup, "fixupId" | "branch" | "commitSha" | "diffSha256">,
): string {
  return `appr-${sha256Hex(
    [TRIAGE_APPROVAL_ACTION, meta.fixupId, meta.branch, meta.commitSha, meta.diffSha256].join("|"),
  ).slice(0, 16)}`;
}

export function createFixupApprovalRequest(
  meta: Pick<StagedFixup, "fixupId" | "branch" | "commitSha" | "diffSha256">,
  options: { now?: Date; requestedBy?: string } = {},
): TriageApprovalRecord {
  return {
    approvalId: fixupApprovalId(meta),
    action: TRIAGE_APPROVAL_ACTION,
    fixupId: meta.fixupId,
    branch: meta.branch,
    commitSha: meta.commitSha,
    diffSha256: meta.diffSha256,
    status: "pending",
    requestedAt: (options.now ?? new Date()).toISOString(),
    requestedBy: options.requestedBy ?? "dirgha-triage",
    decidedAt: null,
    decidedBy: null,
    note: null,
  };
}

/** Record an explicit human decision on a pending fixup approval request. */
export function decideFixupApproval(
  request: TriageApprovalRecord,
  decision: {
    decision: "approved" | "rejected";
    decidedBy: string;
    note?: string;
    now?: Date;
  },
): TriageApprovalRecord {
  if (request.status !== "pending") {
    throw new Error(`triage: approval ${request.approvalId} is already ${request.status}`);
  }
  const decidedBy = decision.decidedBy.trim();
  if (!decidedBy) throw new Error("triage: approval decision requires a non-empty decidedBy");
  return {
    ...request,
    status: decision.decision,
    decidedAt: (decision.now ?? new Date()).toISOString(),
    decidedBy,
    note: decision.note ?? null,
  };
}

function approvalProblem(
  stage: StagedFixup,
  approval: TriageApprovalRecord | null | undefined,
): string | null {
  if (!approval || typeof approval !== "object") return "approval_required";
  if (approval.action !== TRIAGE_APPROVAL_ACTION) return "approval_mismatch";
  if (
    approval.fixupId !== stage.fixupId ||
    approval.branch !== stage.branch ||
    approval.commitSha !== stage.commitSha ||
    approval.diffSha256 !== stage.diffSha256 ||
    approval.approvalId !== fixupApprovalId(stage)
  ) {
    return "approval_mismatch";
  }
  if (approval.status === "pending") return "approval_pending";
  if (approval.status === "rejected") return "approval_rejected";
  if (approval.status !== "approved") return "approval_invalid";
  if (!approval.decidedBy || approval.decidedBy.trim().length === 0) {
    return "approval_invalid";
  }
  if (!approval.decidedAt || approval.decidedAt.trim().length === 0) {
    return "approval_invalid";
  }
  return null;
}

async function cleanupWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
): Promise<void> {
  try {
    await runTriageGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    /* best effort */
  }
  try {
    await runTriageGit(repoRoot, ["branch", "-D", branch]);
  } catch {
    /* best effort */
  }
  try {
    await rm(dirname(worktreePath), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

async function uniqueBranchName(repoRoot: string, base: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const existing = await runTriageGit(repoRoot, ["branch", "--list", candidate]);
    if (existing.stdout.trim().length === 0) return candidate;
  }
  throw new TriageGitError("branch_unavailable", `triage: could not find a free branch name for ${base}`);
}

function diagnosisAuditFields(analysis: TriageAnalysis): Record<string, unknown> {
  const top = analysis.diagnoses[0];
  return {
    status: analysis.status,
    diagnosisCount: analysis.diagnoses.length,
    failingStep: analysis.failingStep ?? null,
    topFingerprint: top?.fingerprint ?? null,
    topClass: top?.errorClass ?? null,
    topFile: top?.file ?? null,
    topLine: top?.line ?? null,
    reason: analysis.reason ?? null,
    redacted: analysis.stats.redacted,
  };
}

/**
 * Analyze a CI log and stage a local fixup commit in an isolated worktree.
 * Never pushes; returns `staged` with a pending approval record on success.
 */
export async function stageFixup(input: StageFixupInput): Promise<StageFixupResult> {
  const now = input.now ?? (() => new Date());
  const actor = input.actor ?? "dirgha-triage";
  const auditPath = input.auditPath ?? defaultTriageAuditPath();
  const analysis = analyzeCiLog(input.log);

  await appendTriageAudit(auditPath, {
    ts: now().toISOString(),
    kind: "triage.diagnosis",
    actor,
    summary: analysis.summary,
    ...diagnosisAuditFields(analysis),
  });

  if (analysis.status === "unknown") {
    const reason = analysis.reason ?? "no_recognized_ci_failure_patterns";
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_unknown",
      actor,
      summary: `No fixup staged: ${reason}`,
      reason,
      pushed: false,
    });
    return {
      status: "unknown",
      reason,
      diagnosis: analysis,
      auditPath,
      pushed: false,
    };
  }

  const repoRoot = resolve(input.repoRoot);
  const topLevel = (await runTriageGit(repoRoot, ["rev-parse", "--show-toplevel"])).stdout.trim();
  const baseRef = input.baseRef ?? "HEAD";
  const baseCommit = (
    await runTriageGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])
  ).stdout.trim();
  const baseBranch = (
    await runTriageGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
  ).stdout.trim();

  const primary = analysis.diagnoses[0]!;
  const fixupId = sha256Hex(`${baseCommit}\n${primary.fingerprint}\n${input.log.length}`).slice(0, 12);
  const branch = await uniqueBranchName(
    repoRoot,
    input.branchName ?? `triage/fixup-${fixupId}`,
  );
  const rootParent = input.worktreeRoot ?? tmpdir();
  const worktreeParent = await mkdtemp(join(rootParent, "dirgha-triage-"));
  const worktreePath = join(worktreeParent, "worktree");

  try {
    await runTriageGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommit]);
  } catch (error) {
    await rm(worktreeParent, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const listFiles = async (): Promise<string[]> => {
    try {
      const out = await runTriageGit(worktreePath, ["ls-files"]);
      return out.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };

  const ctx = createFixContext(worktreePath, topLevel, analysis, listFiles);
  let fixResult;
  try {
    fixResult = await (input.fixer ?? ruleBasedFixer)(ctx);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await cleanupWorktree(repoRoot, worktreePath, branch);
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_error",
      actor,
      summary: `Fixer failed: ${reason}`,
      reason,
      fixupId,
      branch,
      pushed: false,
    });
    return {
      status: "fixer_error",
      reason,
      diagnosis: analysis,
      auditPath,
      pushed: false,
    };
  }

  if (!fixResult.applied) {
    await cleanupWorktree(repoRoot, worktreePath, branch);
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_no_fix",
      actor,
      summary: fixResult.description,
      reason: "fixer_declined",
      fixupId,
      branch,
      notes: fixResult.notes ?? [],
      pushed: false,
    });
    return {
      status: "no_fix",
      reason: "fixer_declined",
      fixerDescription: fixResult.description,
      diagnosis: analysis,
      auditPath,
      pushed: false,
    };
  }

  const status = await runTriageGit(worktreePath, ["status", "--porcelain"]);
  if (status.stdout.trim().length === 0) {
    await cleanupWorktree(repoRoot, worktreePath, branch);
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_no_fix",
      actor,
      summary: "Fixer reported applied but produced no file changes",
      reason: "fixer_made_no_changes",
      fixupId,
      branch,
      pushed: false,
    });
    return {
      status: "no_fix",
      reason: "fixer_made_no_changes",
      fixerDescription: fixResult.description,
      diagnosis: analysis,
      auditPath,
      pushed: false,
    };
  }

  await runTriageGit(worktreePath, ["add", "-A"]);
  const location = primary.file ?? primary.step ?? "ci";
  const commitMessage = `fix(triage): ${primary.errorClass} in ${location}`;
  await runTriageGit(worktreePath, [
    "-c",
    "user.name=Dirgha Triage",
    "-c",
    "user.email=triage@dirgha.local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--signoff",
    "-m",
    commitMessage,
  ]);

  const commitSha = (await runTriageGit(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  const diff = (
    await runTriageGit(worktreePath, ["diff", "--no-color", "--no-ext-diff", baseCommit, commitSha])
  ).stdout;
  const diffSha256 = sha256Hex(diff);
  const filesChanged = (
    await runTriageGit(worktreePath, ["diff", "--name-only", baseCommit, commitSha])
  ).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const approval = createFixupApprovalRequest(
    { fixupId, branch, commitSha, diffSha256 },
    { now: now(), requestedBy: actor },
  );

  const staged: StagedFixup = {
    status: "staged",
    fixupId,
    repoRoot: topLevel,
    worktreePath,
    branch,
    baseRef,
    baseBranch,
    baseCommit,
    commitSha,
    diff,
    diffSha256,
    filesChanged,
    diagnosis: analysis,
    fixer: { description: fixResult.description, notes: fixResult.notes },
    approval,
    auditPath,
    pushed: false,
  };

  await appendTriageAudit(auditPath, {
    ts: now().toISOString(),
    kind: "triage.fixup_staged",
    actor,
    summary: `Staged ${fixupId} on ${branch}: ${fixResult.description}`,
    fixupId,
    branch,
    baseCommit,
    commitSha,
    diffSha256,
    filesChanged,
    approvalId: approval.approvalId,
    pushed: false,
  });

  return staged;
}

/**
 * Apply an approved fixup to the base branch with a local fast-forward merge.
 * Blocks unless the approval record is approved and bound to this exact fixup.
 * Never pushes; the returned `pushed` field is always `false`.
 */
export async function applyApprovedFixup(input: ApplyFixupInput): Promise<ApplyFixupResult> {
  const now = input.now ?? (() => new Date());
  const actor = input.actor ?? "dirgha-triage";
  const stage = input.stage;
  const auditPath = input.auditPath ?? stage.auditPath ?? defaultTriageAuditPath();
  const problem = approvalProblem(stage, input.approval);

  if (problem) {
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_apply_blocked",
      actor,
      summary: `Blocked apply of ${stage.fixupId}: ${problem}`,
      fixupId: stage.fixupId,
      branch: stage.branch,
      approvalId: input.approval?.approvalId ?? null,
      reason: problem,
      pushed: false,
    });
    return { applied: false, reason: problem, pushed: false, auditPath };
  }

  const repoRoot = resolve(input.repoRoot);
  const currentBranch = (
    await runTriageGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
  ).stdout.trim();
  if (currentBranch !== stage.baseBranch) {
    const reason = "base_branch_changed";
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_apply_blocked",
      actor,
      summary: `Blocked apply of ${stage.fixupId}: ${reason}`,
      fixupId: stage.fixupId,
      branch: stage.branch,
      approvalId: input.approval.approvalId,
      reason,
      currentBranch,
      expectedBranch: stage.baseBranch,
      pushed: false,
    });
    return { applied: false, reason, pushed: false, auditPath };
  }

  try {
    await runTriageGit(repoRoot, ["merge", "--ff-only", stage.commitSha]);
  } catch (error) {
    const reason = "merge_failed";
    await appendTriageAudit(auditPath, {
      ts: now().toISOString(),
      kind: "triage.fixup_apply_blocked",
      actor,
      summary: `Blocked apply of ${stage.fixupId}: ${reason}`,
      fixupId: stage.fixupId,
      branch: stage.branch,
      approvalId: input.approval.approvalId,
      reason,
      detail: error instanceof Error ? error.message : String(error),
      pushed: false,
    });
    return { applied: false, reason, pushed: false, auditPath };
  }

  await appendTriageAudit(auditPath, {
    ts: now().toISOString(),
    kind: "triage.fixup_applied",
    actor,
    summary: `Applied ${stage.fixupId} to ${stage.baseBranch} locally (not pushed)`,
    fixupId: stage.fixupId,
    branch: stage.branch,
    commitSha: stage.commitSha,
    baseBranch: stage.baseBranch,
    approvalId: input.approval.approvalId,
    decidedBy: input.approval.decidedBy,
    pushed: false,
  });

  return {
    applied: true,
    mergedCommit: stage.commitSha,
    baseBranch: stage.baseBranch,
    pushed: false,
    auditPath,
  };
}

/** Read a JSONL audit file (used by tests and callers verifying records). */
export async function readTriageAudit(auditPath: string): Promise<TriageAuditEntry[]> {
  const { readFile } = await import("node:fs/promises");
  let text: string;
  try {
    text = await readFile(auditPath, "utf8");
  } catch {
    return [];
  }
  const entries: TriageAuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as TriageAuditEntry);
    } catch {
      /* skip malformed line */
    }
  }
  return entries;
}

/** Best-effort listing helper re-exported for callers that clean temp roots. */
export async function listTriageTempRoots(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && e.name.startsWith("dirgha-triage-")).map((e) => join(root, e.name));
  } catch {
    return [];
  }
}

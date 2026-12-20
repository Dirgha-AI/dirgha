import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TRIAGE_ALLOWED_GIT_SUBCOMMANDS,
  applyApprovedFixup,
  decideFixupApproval,
  readTriageAudit,
  runTriageGit,
  stageFixup,
} from "../index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
    },
  }).trim();
}

const FIXED_NOW = () => new Date("2026-12-19T12:00:00.000Z");

const MISSING_IMPORT_LOG = [
  "2026-12-19T10:00:00.000Z ##[group]Run npm test",
  "2026-12-19T10:00:01.000Z src/main.ts(2,10): error TS2304: Cannot find name 'add'.",
  "2026-12-19T10:00:01.000Z ##[error]src/main.ts(2,10): error TS2304: Cannot find name 'add'.",
  "2026-12-19T10:00:01.000Z ##[error]Process completed with exit code 1.",
  "2026-12-19T10:00:01.000Z ##[endgroup]",
].join("\n");

interface Fixture {
  dir: string;
  repo: string;
  remote: string;
  initialMain: string;
  auditPath: string;
  worktreeRoot: string;
}

async function createFixture(files: Record<string, string>): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-triage-test-"));
  const repo = join(dir, "repo");
  const remote = join(dir, "remote.git");
  const worktreeRoot = join(dir, "worktrees");
  await mkdir(repo, { recursive: true });
  await mkdir(worktreeRoot, { recursive: true });
  git(dir, ["init", "--bare", remote]);
  git(repo, ["init", "-b", "main"]);
  await writeFile(join(repo, "README.md"), "# fixture\n", "utf8");
  for (const [rel, content] of Object.entries(files)) {
    const path = join(repo, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content, "utf8");
  }
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "initial"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  const initialMain = git(repo, ["rev-parse", "HEAD"]);
  return {
    dir,
    repo,
    remote,
    initialMain,
    auditPath: join(dir, "audit.jsonl"),
    worktreeRoot,
  };
}

describe("triage fixup staging and approval gate", () => {
  let fixtures: Fixture[] = [];

  beforeEach(() => {
    fixtures = [];
  });

  afterEach(async () => {
    for (const f of fixtures) {
      await rm(f.dir, { recursive: true, force: true });
    }
  });

  async function fixture(files: Record<string, string>): Promise<Fixture> {
    const created = await createFixture(files);
    fixtures.push(created);
    return created;
  }

  it("diagnoses a failing CI log and stages a rule-based fixup commit in an isolated worktree", async () => {
    const f = await fixture({
      "src/main.ts": "export function main() {\n  return add(1, 2);\n}\n",
      "src/math.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    });
    const result = await stageFixup({
      repoRoot: f.repo,
      log: MISSING_IMPORT_LOG,
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      actor: "test-worker",
      now: FIXED_NOW,
    });
    expect(result.status).toBe("staged");
    if (result.status !== "staged") return;

    expect(result.pushed).toBe(false);
    expect(result.branch).toMatch(/^triage\/fixup-[0-9a-f]{12}$/);
    expect(result.fixupId).toMatch(/^[0-9a-f]{12}$/);
    expect(result.diagnosis.status).toBe("diagnosed");
    expect(result.diagnosis.diagnoses[0]!.file).toBe("src/main.ts");
    expect(result.filesChanged).toEqual(["src/main.ts"]);
    expect(result.diff).toContain('import { add } from "./math.js";');
    expect(result.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.approval.status).toBe("pending");
    expect(result.approval.action).toBe("triage.apply_fixup");
    expect(result.approval.fixupId).toBe(result.fixupId);
    expect(result.approval.commitSha).toBe(result.commitSha);
    expect(result.approval.diffSha256).toBe(result.diffSha256);
    expect(result.fixer.description).toContain('Added missing import for "add"');

    // Base branch was not mutated by staging.
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);
    const worktreeFile = await readFile(join(result.worktreePath, "src/main.ts"), "utf8");
    expect(worktreeFile.startsWith('import { add } from "./math.js";')).toBe(true);
    // The commit is real and local on the fixup branch.
    expect(git(f.repo, ["rev-parse", result.branch])).toBe(result.commitSha);
    expect(git(f.repo, ["log", "-1", "--format=%s", result.commitSha])).toContain(
      "fix(triage):",
    );

    // Nothing was pushed to the configured remote.
    expect(git(f.repo, ["ls-remote", "--heads", "origin", result.branch])).toBe("");
    const remoteMain = git(f.remote, ["rev-parse", "refs/heads/main"]);
    expect(remoteMain).toBe(f.initialMain);

    const audit = await readTriageAudit(f.auditPath);
    expect(audit.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["triage.diagnosis", "triage.fixup_staged"]),
    );
    const stagedEntry = audit.find((e) => e.kind === "triage.fixup_staged");
    expect(stagedEntry).toMatchObject({
      fixupId: result.fixupId,
      branch: result.branch,
      commitSha: result.commitSha,
      diffSha256: result.diffSha256,
      approvalId: result.approval.approvalId,
      pushed: false,
    });
  });

  it("fixes a one-edit identifier typo with the deterministic rule fixer", async () => {
    const f = await fixture({
      "src/typo.ts": [
        "export function receive(n: number): number {",
        "  return n;",
        "}",
        "export function run(): number {",
        "  return recieve(1);",
        "}",
        "",
      ].join("\n"),
    });
    const log = "src/typo.ts(5,10): error TS2304: Cannot find name 'recieve'.";
    const result = await stageFixup({
      repoRoot: f.repo,
      log,
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      now: FIXED_NOW,
    });
    expect(result.status).toBe("staged");
    if (result.status !== "staged") return;
    expect(result.fixer.description).toContain('Corrected undefined identifier "recieve" to "receive"');
    expect(result.diff).toContain("-  return recieve(1);");
    expect(result.diff).toContain("+  return receive(1);");
    expect(result.pushed).toBe(false);
  });

  it("supports a scripted fixer hook and records its description", async () => {
    const f = await fixture({
      "src/sum.ts":
        "export function sum(a: number, b: number): number {\n  return a - b;\n}\n",
    });
    const log = [
      "##[group]Run vitest",
      "FAIL  src/sum.test.ts > sums two numbers",
      " × sums two numbers",
      "AssertionError: expected 1 to be 5",
    ].join("\n");
    let seenClass = "";
    const result = await stageFixup({
      repoRoot: f.repo,
      log,
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      now: FIXED_NOW,
      fixer: async (ctx) => {
        seenClass = ctx.primary.errorClass;
        const content = await ctx.readFile("src/sum.ts");
        if (!content) return { applied: false, description: "missing file" };
        await ctx.writeFile("src/sum.ts", content.replace("return a - b;", "return a + b;"));
        return { applied: true, description: "scripted sum fix", files: ["src/sum.ts"] };
      },
    });
    expect(result.status).toBe("staged");
    if (result.status !== "staged") return;
    expect(seenClass).toBe("test");
    expect(result.fixer.description).toBe("scripted sum fix");
    expect(result.diff).toContain("+  return a + b;");
    expect(result.pushed).toBe(false);
  });

  it("blocks apply until an approval record is approved and bound to the fixup", async () => {
    const f = await fixture({
      "src/main.ts": "export function main() {\n  return add(1, 2);\n}\n",
      "src/math.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    });
    const staged = await stageFixup({
      repoRoot: f.repo,
      log: MISSING_IMPORT_LOG,
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      now: FIXED_NOW,
    });
    expect(staged.status).toBe("staged");
    if (staged.status !== "staged") return;

    // Pending approval blocks.
    const pendingApply = await applyApprovedFixup({
      repoRoot: f.repo,
      stage: staged,
      approval: staged.approval,
      now: FIXED_NOW,
    });
    expect(pendingApply.applied).toBe(false);
    expect(pendingApply.reason).toBe("approval_pending");
    expect(pendingApply.pushed).toBe(false);
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);

    // Approval bound to a different diff is rejected.
    const mismatched = {
      ...staged.approval,
      status: "approved" as const,
      decidedBy: "alice",
      decidedAt: "2026-12-19T12:05:00.000Z",
      diffSha256: "0".repeat(64),
    };
    const mismatchApply = await applyApprovedFixup({
      repoRoot: f.repo,
      stage: staged,
      approval: mismatched,
      now: FIXED_NOW,
    });
    expect(mismatchApply.applied).toBe(false);
    expect(mismatchApply.reason).toBe("approval_mismatch");
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);

    // Rejected approval blocks.
    const rejected = decideFixupApproval(staged.approval, {
      decision: "rejected",
      decidedBy: "alice",
      note: "not the right fix",
      now: new Date("2026-12-19T12:06:00.000Z"),
    });
    const rejectedApply = await applyApprovedFixup({
      repoRoot: f.repo,
      stage: staged,
      approval: rejected,
      now: FIXED_NOW,
    });
    expect(rejectedApply.applied).toBe(false);
    expect(rejectedApply.reason).toBe("approval_rejected");
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);

    // Explicit approval applies locally and still never pushes.
    const approved = decideFixupApproval(staged.approval, {
      decision: "approved",
      decidedBy: "alice",
      note: "ship it",
      now: new Date("2026-12-19T12:07:00.000Z"),
    });
    const applied = await applyApprovedFixup({
      repoRoot: f.repo,
      stage: staged,
      approval: approved,
      now: FIXED_NOW,
    });
    expect(applied.applied).toBe(true);
    expect(applied.mergedCommit).toBe(staged.commitSha);
    expect(applied.baseBranch).toBe("main");
    expect(applied.pushed).toBe(false);
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(staged.commitSha);
    expect(git(f.remote, ["rev-parse", "refs/heads/main"])).toBe(f.initialMain);
    expect(git(f.repo, ["ls-remote", "--heads", "origin", staged.branch])).toBe("");

    const audit = await readTriageAudit(f.auditPath);
    expect(audit.some((e) => e.kind === "triage.fixup_apply_blocked" && e.reason === "approval_pending")).toBe(true);
    expect(audit.some((e) => e.kind === "triage.fixup_apply_blocked" && e.reason === "approval_mismatch")).toBe(true);
    expect(audit.some((e) => e.kind === "triage.fixup_apply_blocked" && e.reason === "approval_rejected")).toBe(true);
    const appliedEntry = audit.find((e) => e.kind === "triage.fixup_applied");
    expect(appliedEntry).toMatchObject({
      fixupId: staged.fixupId,
      approvalId: approved.approvalId,
      decidedBy: "alice",
      pushed: false,
    });
  });

  it("validates approval decisions fail closed", () => {
    const request = {
      approvalId: "appr-1",
      action: "triage.apply_fixup" as const,
      fixupId: "f1",
      branch: "triage/fixup-f1",
      commitSha: "a".repeat(40),
      diffSha256: "b".repeat(64),
      status: "pending" as const,
      requestedAt: "2026-12-19T12:00:00.000Z",
      decidedAt: null,
      decidedBy: null,
      note: null,
    };
    expect(() => decideFixupApproval(request, { decision: "approved", decidedBy: "   " })).toThrow(
      /decidedBy/,
    );
    const approved = decideFixupApproval(request, {
      decision: "approved",
      decidedBy: "alice",
      now: new Date("2026-12-19T12:01:00.000Z"),
    });
    expect(approved.status).toBe("approved");
    expect(approved.decidedAt).toBe("2026-12-19T12:01:00.000Z");
    expect(() =>
      decideFixupApproval(approved, { decision: "rejected", decidedBy: "bob" }),
    ).toThrow(/already approved/);
  });

  it("returns honest unknown for an unparseable log without creating a branch", async () => {
    const f = await fixture({
      "src/main.ts": "export const value = 1;\n",
    });
    const result = await stageFixup({
      repoRoot: f.repo,
      log: "the pipeline had a bad day\nnothing specific to report",
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      now: FIXED_NOW,
    });
    expect(result.status).toBe("unknown");
    if (result.status !== "unknown") return;
    expect(result.reason).toBe("no_recognized_ci_failure_patterns");
    expect(result.pushed).toBe(false);
    expect(result.diagnosis.diagnoses).toEqual([]);
    expect(git(f.repo, ["branch", "--list", "triage/*"])).toBe("");
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);
    const audit = await readTriageAudit(f.auditPath);
    expect(audit.some((e) => e.kind === "triage.fixup_unknown" && e.pushed === false)).toBe(true);
  });

  it("returns honest no_fix and cleans up the worktree when no rule matches", async () => {
    const f = await fixture({
      "src/sum.ts":
        "export function sum(a: number, b: number): number {\n  return a - b;\n}\n",
    });
    const log = [
      "##[group]Run vitest",
      "FAIL  src/sum.test.ts > sums two numbers",
      " × sums two numbers",
      "AssertionError: expected 1 to be 5",
    ].join("\n");
    const result = await stageFixup({
      repoRoot: f.repo,
      log,
      worktreeRoot: f.worktreeRoot,
      auditPath: f.auditPath,
      now: FIXED_NOW,
    });
    expect(result.status).toBe("no_fix");
    if (result.status !== "no_fix") return;
    expect(result.reason).toBe("fixer_declined");
    expect(result.pushed).toBe(false);
    expect(git(f.repo, ["branch", "--list", "triage/*"])).toBe("");
    expect(git(f.repo, ["rev-parse", "HEAD"])).toBe(f.initialMain);
    const audit = await readTriageAudit(f.auditPath);
    expect(audit.some((e) => e.kind === "triage.fixup_no_fix" && e.pushed === false)).toBe(true);
  });

  it("refuses every network or non-local git subcommand via the allowlist", async () => {
    const f = await fixture({ "README.md": "# fixture\n" });
    for (const sub of ["push", "fetch", "pull", "remote", "ls-remote", "clone"]) {
      expect(TRIAGE_ALLOWED_GIT_SUBCOMMANDS.has(sub)).toBe(false);
      await expect(runTriageGit(f.repo, [sub, "origin"])).rejects.toMatchObject({
        code: "git_command_not_allowed",
      });
    }
    // Even a prefixed allowed-looking invocation cannot smuggle push.
    await expect(
      runTriageGit(f.repo, ["-c", "user.name=Test", "push", "origin", "main"]),
    ).rejects.toMatchObject({ code: "git_command_not_allowed" });
  });
});

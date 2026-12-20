import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyApprovedFix,
  createApprovalRecord,
  isGitCommandAllowed,
  proposeFixes,
  pushFix,
  triageLogs,
  type FixApproval,
  type FixProposal,
} from "../index.js";

const pexec = promisify(execFile);
const FIXTURE_REPO = fileURLToPath(
  new URL("../../../fixtures/monitor/seed-repo", import.meta.url),
);
const FIXTURE_LOG = fileURLToPath(
  new URL("../../../fixtures/monitor/logs/production.log", import.meta.url),
);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await pexec("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Monitor Test",
      GIT_AUTHOR_EMAIL: "monitor-test@example.invalid",
      GIT_COMMITTER_NAME: "Monitor Test",
      GIT_COMMITTER_EMAIL: "monitor-test@example.invalid",
    },
  });
  return String(stdout).trim();
}

async function makeSeededRepo(root: string): Promise<{
  repo: string;
  remote: string;
}> {
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  await cp(FIXTURE_REPO, repo, { recursive: true });
  await pexec("git", ["init", "-q"], { cwd: repo });
  await git(["add", "."], repo);
  await git(["commit", "-q", "-m", "seed fixture repo"], repo);
  await pexec("git", ["init", "-q", "--bare", remote], { cwd: root });
  await git(["remote", "add", "origin", remote], repo);
  return { repo, remote };
}

describe("monitor fix proposals and approval gate", () => {
  let root: string;
  let repo: string;
  let remote: string;
  let worktreeRoot: string;
  let auditFile: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dirgha-monitor-fix-"));
    ({ repo, remote } = await makeSeededRepo(root));
    worktreeRoot = join(root, "worktrees");
    auditFile = join(root, "audit", "monitor.jsonl");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("stages verified draft proposals in isolated worktrees and reports unmatched honestly", async () => {
    const text = await readFile(FIXTURE_LOG, "utf8");
    const triage = triageLogs(text, { source: "production.log" });
    const artifact = await proposeFixes(triage, {
      repoPath: repo,
      worktreeRoot,
      auditFile,
    });

    expect(artifact.proposals).toHaveLength(2);
    expect(artifact.unmatched.length).toBeGreaterThanOrEqual(3);
    for (const unmatched of artifact.unmatched) {
      expect(unmatched.status).toBe("no_automated_fix");
      expect(unmatched.message).toBe("no automated fix; diagnosis only");
    }
    const retry = artifact.proposals.find(
      (p) => p.ruleId === "js-undefined-retry-delay",
    );
    expect(retry).toBeDefined();
    expect(retry?.state).toBe("draft_awaiting_approval");
    expect(retry?.verification.status).toBe("passed");
    expect(retry?.verification.command).toBe("node test/retry.test.js");
    expect(retry?.changedFiles).toEqual(["src/retry.js"]);
    expect(retry?.patch).toContain("-  const delay = cfg.retry.delayMs;");
    expect(retry?.patch).toContain(
      "+  const delay = cfg.retry?.delayMs ?? 1000;",
    );
    expect(retry?.patchSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(retry?.push.allowed).toBe(false);
    expect(retry?.worktreePath).not.toBe(repo);
    expect(retry?.branch).toMatch(/^monitor\/fix-[a-f0-9]{16}$/);

    // Parent repo working tree was not modified by staging.
    const parentRetry = await readFile(join(repo, "src/retry.js"), "utf8");
    expect(parentRetry).toContain("const delay = cfg.retry.delayMs;");

    // Worktree contains the verified change and branch exists locally.
    const wtRetry = await readFile(
      join(retry!.worktreePath, "src/retry.js"),
      "utf8",
    );
    expect(wtRetry).toContain("const delay = cfg.retry?.delayMs ?? 1000;");
    const branches = await git(["branch", "--list", "monitor/fix-*"], repo);
    expect(branches).toContain(retry!.branch);

    // Audit JSONL records the proposal, redacted, and no push occurred.
    const auditLines = (await readFile(auditFile, "utf8")).trim().split("\n");
    expect(auditLines.length).toBe(2);
    const entries = auditLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(entries.every((e) => e.kind === "monitor.fix.proposed")).toBe(true);
    expect(entries.every((e) => e.pushed === false)).toBe(true);
    expect(auditLines.join("\n")).not.toContain("oncall.engineer@example.com");
    const remoteRefs = await git(["--git-dir", remote, "for-each-ref"], root);
    expect(remoteRefs).toBe("");
  });

  it("requires a matching approval record before applying and never pushes", async () => {
    const text = await readFile(FIXTURE_LOG, "utf8");
    const artifact = await proposeFixes(triageLogs(text), {
      repoPath: repo,
      worktreeRoot,
      auditFile,
    });
    const proposal = artifact.proposals.find(
      (p) => p.ruleId === "js-undefined-retry-delay",
    ) as FixProposal;
    expect(proposal).toBeDefined();

    // No approval -> refused, repo unchanged.
    const noApproval = await applyApprovedFix(proposal, null, {
      repoPath: repo,
      auditFile,
    });
    expect(noApproval.applied).toBe(false);
    expect(noApproval.pushed).toBe(false);
    expect(noApproval.reason).toBe("approval_required");
    expect(await readFile(join(repo, "src/retry.js"), "utf8")).toContain(
      "cfg.retry.delayMs",
    );

    // Wrong patch binding -> refused.
    const valid = createApprovalRecord(proposal, {
      approver: "oncall-lead",
      now: new Date("2026-12-19T11:00:00Z"),
    });
    const tampered: FixApproval = { ...valid, patchSha256: "0".repeat(64) };
    const mismatch = await applyApprovedFix(proposal, tampered, {
      repoPath: repo,
      auditFile,
    });
    expect(mismatch.applied).toBe(false);
    expect(mismatch.reason).toBe("approval_patch_mismatch");

    // Denied approval -> refused.
    const denied = createApprovalRecord(proposal, {
      approver: "oncall-lead",
      decision: "denied",
      note: "not yet",
    });
    const deniedRes = await applyApprovedFix(proposal, denied, {
      repoPath: repo,
      auditFile,
    });
    expect(deniedRes.applied).toBe(false);
    expect(deniedRes.reason).toBe("approval_denied");

    // Valid approval -> applied to parent working tree, verified, not pushed.
    const applied = await applyApprovedFix(proposal, valid, {
      repoPath: repo,
      auditFile,
    });
    expect(applied.applied).toBe(true);
    expect(applied.pushed).toBe(false);
    expect(applied.approver).toBe("oncall-lead");
    expect(applied.files).toEqual(["src/retry.js"]);
    const updated = await readFile(join(repo, "src/retry.js"), "utf8");
    expect(updated).toContain("const delay = cfg.retry?.delayMs ?? 1000;");
    const verify = await pexec(process.execPath, ["test/retry.test.js"], {
      cwd: repo,
    });
    expect(String(verify.stdout)).toContain("retry ok");

    // Audit JSONL has proposed + applied + refusal entries, all redacted.
    const auditRaw = await readFile(auditFile, "utf8");
    const entries = auditRaw
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toContain("monitor.fix.proposed");
    expect(kinds).toContain("monitor.fix.apply_refused");
    expect(kinds).toContain("monitor.fix.applied");
    const appliedEntry = entries.find((e) => e.kind === "monitor.fix.applied");
    expect(appliedEntry?.approver).toBe("oncall-lead");
    expect(appliedEntry?.pushed).toBe(false);
    expect(auditRaw).not.toContain("oncall.engineer@example.com");

    // Remote is still empty: nothing was pushed automatically.
    expect(await git(["--git-dir", remote, "for-each-ref"], root)).toBe("");
    const push = pushFix();
    expect(push.pushed).toBe(false);
    expect(push.reason).toContain("never pushes");
    expect(isGitCommandAllowed(["push", "origin", "main"])).toBe(false);
    expect(isGitCommandAllowed(["remote", "add", "origin", "x"])).toBe(false);
    expect(isGitCommandAllowed(["worktree", "add"])).toBe(true);
    expect(isGitCommandAllowed(["apply", "-"])).toBe(true);
  });

  it("returns diagnosis-only when no fix rule matches", async () => {
    const triage = triageLogs(
      "2026-12-19T10:00:00Z ERROR Disk full on /var/lib/data\n",
    );
    const artifact = await proposeFixes(triage, {
      repoPath: repo,
      worktreeRoot,
      auditFile,
    });
    expect(artifact.proposals).toEqual([]);
    expect(artifact.unmatched).toHaveLength(1);
    expect(artifact.unmatched[0].message).toBe("no automated fix; diagnosis only");
    expect(artifact.unmatched[0].status).toBe("no_automated_fix");
    await expect(readFile(auditFile, "utf8")).rejects.toThrow();
  });

  it("reports a matched rule honestly when the expected source is absent", async () => {
    const file = join(repo, "src/retry.js");
    const original = await readFile(file, "utf8");
    await writeFile(file, original.replace("  const delay = cfg.retry.delayMs;\n", "  return 1000;\n"), "utf8");
    await git(["add", "."], repo);
    await git(["commit", "-q", "-m", "change fixture source"], repo);

    const triage = triageLogs(
      [
        "2026-12-19T10:00:00Z ERROR TypeError: Cannot read properties of undefined (reading 'delayMs')",
        "    at loadRetryConfig (src/retry.js:2:27)",
      ].join("\n"),
    );
    const artifact = await proposeFixes(triage, {
      repoPath: repo,
      worktreeRoot,
      auditFile,
    });
    expect(artifact.proposals).toEqual([]);
    expect(artifact.unmatched).toHaveLength(1);
    expect(artifact.unmatched[0].message).toBe("no automated fix; diagnosis only");
    expect(artifact.unmatched[0].detail).toContain("expected source pattern was not found");
  });
});

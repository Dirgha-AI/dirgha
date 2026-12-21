/**
 * Offline tests for `dirgha browser-qa` CLI wiring: real fixture journey,
 * approve/apply approval gate, push refusal, and honest chromium-missing exit.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserQaSubcommand } from "../browser-qa.js";

const pexec = promisify(execFile);
const FIXTURE_DIR = fileURLToPath(new URL("../../../../fixtures/browser-qa/", import.meta.url));
const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function makeTempRepo(): Promise<string> {
  const repo = await tempDir("dirgha-bqa-cli-repo-");
  await cp(FIXTURE_DIR, join(repo, "fixtures", "browser-qa"), { recursive: true });
  await pexec("git", ["init", "-q"], { cwd: repo });
  await pexec("git", ["config", "user.email", "qa@example.test"], { cwd: repo });
  await pexec("git", ["config", "user.name", "QA Fixture"], { cwd: repo });
  await pexec("git", ["add", "."], { cwd: repo });
  await pexec("git", ["commit", "-q", "-m", "fixture: seed buggy app"], { cwd: repo });
  return repo;
}

async function runCli(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await browserQaSubcommand.run(args, { cwd });
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha browser-qa CLI", () => {
  it("prints help and refuses push", async () => {
    const cwd = await tempDir("dirgha-bqa-cli-cwd-");
    const help = await runCli(["--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha browser-qa <command>");

    const push = await runCli(["push", "--json"], cwd);
    expect(push.code).toBe(1);
    const parsed = JSON.parse(push.out) as { pushed: boolean; reason: string };
    expect(parsed.pushed).toBe(false);
    expect(parsed.reason).toMatch(/auto-push is disabled/);
  });

  it("runs the fixture journey, gates apply on approval, and reports unavailable when chromium is missing", async () => {
    const repo = await makeTempRepo();
    const outDir = join(await tempDir("dirgha-bqa-cli-out-"), "run");
    const worktreeRoot = await tempDir("dirgha-bqa-cli-wt-");
    const auditFile = join(outDir, "audit.jsonl");

    const runRes = await runCli(
      [
        "run",
        "--fixture",
        "--out",
        outDir,
        "--repo",
        repo,
        "--worktree-root",
        worktreeRoot,
        "--audit-file",
        auditFile,
        "--json",
      ],
      repo,
    );
    expect(runRes.code).toBe(1);
    const run = JSON.parse(runRes.out) as {
      status: string;
      failedStepId: string;
      outDir: string;
      evidence?: { evidencePath: string };
      regressionTest?: { path: string };
      fixProposal?: { id: string; state: string; worktreePath: string };
    };
    expect(run.status).toBe("failed");
    expect(run.failedStepId).toBe("assert-order-status");
    expect(run.evidence?.evidencePath).toBeDefined();
    expect(existsSync(run.evidence?.evidencePath ?? "")).toBe(true);
    expect(existsSync(run.regressionTest?.path ?? "")).toBe(true);
    expect(run.fixProposal?.state).toBe("draft_awaiting_approval");
    const runPath = join(outDir, "run.json");
    expect(existsSync(runPath)).toBe(true);

    const approvalPath = join(outDir, "approval.json");
    const approveRes = await runCli(
      ["approve", runPath, "--approver", "reviewer@example.test", "--out", approvalPath],
      repo,
    );
    expect(approveRes.code).toBe(0);
    const approval = JSON.parse(await readFile(approvalPath, "utf8")) as {
      kind: string;
      approver: string;
      decision: string;
    };
    expect(approval.kind).toBe("dirgha.browser-qa.fix-approval.v1");
    expect(approval.approver).toBe("reviewer@example.test");
    expect(approval.decision).toBe("approved");

    // Apply without an approval file is a CLI error.
    const missingApproval = await runCli(
      ["apply", runPath, "--repo", repo, "--json"],
      repo,
    );
    expect(missingApproval.code).toBe(1);
    expect(missingApproval.out).toContain("--approval");

    const applyRes = await runCli(
      ["apply", runPath, "--approval", approvalPath, "--repo", repo, "--audit-file", auditFile, "--json"],
      repo,
    );
    expect(applyRes.code).toBe(0);
    const applied = JSON.parse(applyRes.out) as { applied: boolean; pushed: boolean };
    expect(applied.applied).toBe(true);
    expect(applied.pushed).toBe(false);
    expect(await readFile(join(repo, "fixtures/browser-qa/cart.js"), "utf8")).toContain(
      "items.reduce",
    );

    const unavailableDir = join(await tempDir("dirgha-bqa-cli-unavail-"), "run");
    const unavailableRes = await runCli(
      [
        "run",
        "--fixture",
        "--out",
        unavailableDir,
        "--repo",
        repo,
        "--chromium",
        "/nonexistent/chromium-binary",
        "--json",
      ],
      repo,
    );
    expect(unavailableRes.code).toBe(2);
    const unavailable = JSON.parse(unavailableRes.out) as {
      status: string;
      browser: { available: boolean; reason: string };
    };
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.browser.available).toBe(false);
    expect(unavailable.browser.reason).toBe("chromium_not_found");
  }, 60_000);
});

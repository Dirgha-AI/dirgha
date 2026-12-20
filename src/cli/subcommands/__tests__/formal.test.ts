/**
 * Offline tests for the `dirgha formal` CLI: honest unavailable status when
 * Lean is missing, fake-toolchain success/failure through the real runner,
 * counterexample artifact + isolated worktree draft, and the approval gate
 * around `formal apply` (never auto-push).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { formalSubcommand } from "../formal.js";

const REPO_ROOT = resolve(process.cwd());
const PROVES_FIXTURE = join(REPO_ROOT, "examples", "formal", "proves-permission.json");
const COUNTEREXAMPLE_FIXTURE = join(
  REPO_ROOT,
  "examples",
  "formal",
  "counterexample-concurrency.json",
);

let tmp: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let savedPath: string | undefined;

async function runFormal(
  args: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string }> {
  stdoutSpy.mockClear();
  stderrSpy.mockClear();
  const code = await formalSubcommand.run(args, { cwd });
  return {
    code,
    out: stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
    err: stderrSpy.mock.calls.map(([chunk]) => String(chunk)).join(""),
  };
}

function makeGitRepo(): { repo: string; remote: string } {
  const root = mkdtempSync(join(tmp, "git-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const git = (args: string[], cwd: string): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  git(["config", "user.email", "fixture@example.invalid"], repo);
  git(["config", "user.name", "Fixture"], repo);
  writeFileSync(join(repo, "lock.ts"), "export const lock = { held: false };\n", "utf8");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "fixture"], repo);
  execFileSync("git", ["init", "-q", "--bare", remote], { stdio: "ignore" });
  git(["remote", "add", "origin", remote], repo);
  return { repo, remote };
}

function gitOut(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function writeFakeLean(dir: string, body: string): string {
  const path = join(dir, "lean");
  writeFileSync(path, body, "utf8");
  chmodSync(path, 0o755);
  return path;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "dirgha-formal-cli-"));
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  savedPath = process.env.PATH;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  await rm(tmp, { recursive: true, force: true });
});

describe("dirgha formal CLI", () => {
  it("registers the formal verb and prints help", async () => {
    expect((await findSubcommand("formal"))?.name).toBe("formal");
    const res = await runFormal(["--help"], tmp);
    expect(res.code).toBe(0);
    expect(res.out).toContain("Usage: dirgha formal");
    expect(res.out).toContain("check --file");
    expect(res.out).toContain("counterexample --file");
    expect(res.out).toContain("apply --artifact");
  });

  it("check reports unavailable (exit 3) when Lean is missing, never pass", async () => {
    const empty = join(tmp, "empty-bin");
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    const res = await runFormal(["check", "--file", PROVES_FIXTURE, "--json"], tmp);
    expect(res.code).toBe(3);
    const json = JSON.parse(res.out) as Record<string, any>;
    expect(json.status).toBe("unavailable");
    expect(json.verified).toBe(false);
    expect(json.reason).toContain("not found on PATH");
    expect(json.lean).toBeUndefined();
  });

  it("check verifies a fixture proof through a fake lean toolchain", async () => {
    if (process.platform === "win32") return;
    const bin = join(tmp, "bin-ok");
    mkdirSync(bin, { recursive: true });
    const marker = join(tmp, "invoked.txt");
    writeFakeLean(bin, `#!/bin/sh\nprintf '%s\\n' "$1" > "${marker}"\nexit 0\n`);
    process.env.PATH = bin;
    const outPath = join(tmp, "result.json");
    const res = await runFormal(
      ["check", "--file", PROVES_FIXTURE, "--json", "--out", outPath],
      tmp,
    );
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out) as Record<string, any>;
    expect(json.status).toBe("verified");
    expect(json.verified).toBe(true);
    expect(json.lean.exitCode).toBe(0);
    expect(json.toolchain.available).toBe(true);
    expect(readFileSync(marker, "utf8").trim()).toMatch(/\.Attempt\.lean$/);
    expect(JSON.parse(readFileSync(outPath, "utf8")).status).toBe("verified");
  });

  it("check reports unverified (exit 1) when lean fails", async () => {
    if (process.platform === "win32") return;
    const bin = join(tmp, "bin-fail");
    mkdirSync(bin, { recursive: true });
    writeFakeLean(bin, `#!/bin/sh\necho "error: unsolved goals" >&2\nexit 1\n`);
    process.env.PATH = bin;
    const res = await runFormal(["check", "--file", PROVES_FIXTURE, "--json"], tmp);
    expect(res.code).toBe(1);
    const json = JSON.parse(res.out) as Record<string, any>;
    expect(json.status).toBe("unverified");
    expect(json.verified).toBe(false);
    expect(json.reason).toContain("error");
  });

  it("check rejects an invalid spec with exit 2", async () => {
    const bad = join(tmp, "bad.json");
    await writeFile(bad, JSON.stringify({ kind: "nope" }), "utf8");
    const res = await runFormal(["check", "--file", bad, "--json"], tmp);
    expect(res.code).toBe(2);
    expect(res.err).toContain("invalid task spec");
  });

  it("counterexample writes a draft fix artifact and apply requires approval without pushing", async () => {
    const { repo } = makeGitRepo();
    const artifactPath = join(tmp, "artifact.json");
    const ce = await runFormal(
      [
        "counterexample",
        "--file",
        COUNTEREXAMPLE_FIXTURE,
        "--repo",
        repo,
        "--json",
        "--out",
        artifactPath,
      ],
      repo,
    );
    expect(ce.code).toBe(1);
    const artifact = JSON.parse(ce.out) as Record<string, any>;
    expect(artifact.kind).toBe("dirgha.formal-counterexample.v1");
    expect(artifact.status).toBe("unverified");
    expect(artifact.counterexample.trace).toHaveLength(3);
    expect(artifact.draftFix.status).toBe("draft");
    expect(artifact.draftFix.approval.status).toBe("pending");
    expect(artifact.draftFix.autoPushed).toBe(false);
    expect(existsSync(artifactPath)).toBe(true);
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toContain("export const lock");
    expect(gitOut(["status", "--porcelain"], repo).trim()).toBe("");
    expect(gitOut(["ls-remote", "origin"], repo).trim()).toBe("");

    const pendingApproval = join(tmp, "approval-pending.json");
    await writeFile(
      pendingApproval,
      JSON.stringify({
        status: "pending",
        tool: artifact.draftFix.approval.tool,
        target: artifact.draftFix.approval.target,
      }),
      "utf8",
    );
    const refused = await runFormal(
      [
        "apply",
        "--artifact",
        artifactPath,
        "--approval",
        pendingApproval,
        "--repo",
        repo,
        "--json",
      ],
      repo,
    );
    expect(refused.code).toBe(1);
    const refusedJson = JSON.parse(refused.out) as Record<string, any>;
    expect(refusedJson.applied).toBe(false);
    expect(refusedJson.error).toBe("approval_required");
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toContain("export const lock");

    const approvedApproval = join(tmp, "approval-approved.json");
    await writeFile(
      approvedApproval,
      JSON.stringify({
        status: "approved",
        tool: artifact.draftFix.approval.tool,
        target: artifact.draftFix.approval.target,
        approvalId: "approval-cli-1",
        decidedBy: "human",
      }),
      "utf8",
    );
    const applied = await runFormal(
      [
        "apply",
        "--artifact",
        artifactPath,
        "--approval",
        approvedApproval,
        "--repo",
        repo,
        "--json",
      ],
      repo,
    );
    expect(applied.code).toBe(0);
    const appliedJson = JSON.parse(applied.out) as Record<string, any>;
    expect(appliedJson.applied).toBe(true);
    expect(appliedJson.autoPushed).toBe(false);
    expect(appliedJson.approvalId).toBe("approval-cli-1");
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toContain("if (this.held) return false;");
    expect(gitOut(["status", "--porcelain"], repo).trim()).toBe("M lock.ts");
    expect(gitOut(["ls-remote", "origin"], repo).trim()).toBe("");
  });

  it("apply usage errors return 2", async () => {
    const res = await runFormal(["apply", "--artifact", "only-one.json"], tmp);
    expect(res.code).toBe(2);
    expect(res.err).toContain("requires --artifact");
  });
});

/**
 * Offline tests for the formal verifier core (AV11): toolchain detection,
 * Lean task rendering, bounded runner statuses, deterministic counterexample
 * evaluation and the approval-gated isolated-worktree draft flow.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MISSING_LEAN_REASON,
  applyFormalFix,
  detectLeanToolchain,
  evaluateFormalSpec,
  parseFormalTaskSpec,
  renderLeanTask,
  runFormalCheck,
  runFormalCounterexample,
  type FormalTaskSpec,
  type LeanExecResult,
  type LeanRunner,
} from "../index.js";

const REPO_ROOT = resolve(process.cwd());
const PROVES_FIXTURE = join(REPO_ROOT, "examples", "formal", "proves-permission.json");
const COUNTEREXAMPLE_FIXTURE = join(
  REPO_ROOT,
  "examples",
  "formal",
  "counterexample-concurrency.json",
);

function loadFixture(path: string): FormalTaskSpec {
  return parseFormalTaskSpec(JSON.parse(readFileSync(path, "utf8")));
}

const cleanupPaths: string[] = [];
afterEach(() => {
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop()!;
    rmSync(path, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function makeGitRepo(): { repo: string; remote: string } {
  const root = makeTempDir("dirgha-formal-repo-");
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const git = (args: string[], cwd: string): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" });
  git(["config", "user.email", "fixture@example.invalid"], repo);
  git(["config", "user.name", "Fixture"], repo);
  writeFileSync(join(repo, "lock.ts"), "export const lock = { held: false };\n", "utf8");
  writeFileSync(join(repo, "README.md"), "fixture repo\n", "utf8");
  git(["add", "-A"], repo);
  git(["commit", "-q", "-m", "fixture"], repo);
  execFileSync("git", ["init", "-q", "--bare", remote], { stdio: "ignore" });
  git(["remote", "add", "origin", remote], repo);
  return { repo, remote };
}

function gitOut(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe("Lean toolchain detection", () => {
  it("reports unavailable when lean is absent from PATH", () => {
    const result = detectLeanToolchain({ pathEnv: makeTempDir("dirgha-formal-empty-") });
    expect(result.available).toBe(false);
    expect(result.binaryPath).toBeUndefined();
    expect(result.reason).toBe(MISSING_LEAN_REASON);
  });

  it("looks up the binary without executing it", () => {
    const bin = makeTempDir("dirgha-formal-bin-");
    const marker = join(bin, "executed.marker");
    const leanPath = join(bin, "lean");
    writeFileSync(
      leanPath,
      `#!/bin/sh\necho ran > "${marker}"\nexit 0\n`,
      "utf8",
    );
    chmodSync(leanPath, 0o755);
    const result = detectLeanToolchain({ pathEnv: bin });
    expect(result.available).toBe(true);
    expect(result.binaryPath).toBe(leanPath);
    expect(existsSync(marker)).toBe(false);
  });

  it("ignores a non-executable file named lean on POSIX", () => {
    if (process.platform === "win32") return;
    const bin = makeTempDir("dirgha-formal-noexec-");
    writeFileSync(join(bin, "lean"), "not executable\n", "utf8");
    chmodSync(join(bin, "lean"), 0o644);
    const result = detectLeanToolchain({ pathEnv: bin });
    expect(result.available).toBe(false);
  });
});

describe("formal task spec parsing and rendering", () => {
  it("rejects malformed specs with clear errors", () => {
    expect(() => parseFormalTaskSpec(null)).toThrow(/JSON object/);
    expect(() => parseFormalTaskSpec({ kind: "wrong" })).toThrow(/kind must be/);
    expect(() =>
      parseFormalTaskSpec({
        kind: "dirgha.formal-task.v1",
        id: "bad id!",
        property: { kind: "state_machine", name: "x", description: "y" },
      }),
    ).toThrow(/id must contain/);
    expect(() =>
      parseFormalTaskSpec({
        kind: "dirgha.formal-task.v1",
        id: "ok",
        property: { kind: "other", name: "x", description: "y" },
      }),
    ).toThrow(/property.kind/);
  });

  it("renders theorem stub + proof attempt for all three property kinds", () => {
    for (const kind of ["state_machine", "permission", "concurrency"] as const) {
      const spec = parseFormalTaskSpec({
        kind: "dirgha.formal-task.v1",
        id: `sample-${kind}`,
        property: { kind, name: "sample", description: "sample property" },
      });
      const rendered = renderLeanTask(spec);
      expect(rendered.theoremName).toBe(`sample_${kind}_${kind}`);
      expect(rendered.theoremFile).toBe(`sample-${kind}.Theorem.lean`);
      expect(rendered.attemptFile).toBe(`sample-${kind}.Attempt.lean`);
      expect(rendered.theoremSource).toContain("theorem sample_");
      expect(rendered.theoremSource).toContain("sorry");
      expect(rendered.attemptSource).toContain("sorry");
      expect(rendered.proposition.length).toBeGreaterThan(0);
    }
  });

  it("uses the fixture proposition and proof in the attempt file", () => {
    const rendered = renderLeanTask(loadFixture(PROVES_FIXTURE));
    expect(rendered.theoremSource).toContain(":= by\n  sorry");
    expect(rendered.attemptSource).toContain("exact h p hp");
    expect(rendered.attemptSource).not.toContain("sorry");
  });
});

describe("Lean proof runner statuses", () => {
  it("returns unavailable without invoking the runner when no toolchain exists", async () => {
    const spec = loadFixture(PROVES_FIXTURE);
    let invoked = false;
    const runner: LeanRunner = async () => {
      invoked = true;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 };
    };
    const result = await runFormalCheck(spec, {
      toolchain: { available: false, reason: MISSING_LEAN_REASON },
      runner,
    });
    expect(invoked).toBe(false);
    expect(result.status).toBe("unavailable");
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("not found on PATH");
    expect(result.lean).toBeUndefined();
  });

  it("verifies a fixture proof when the mock runner reports success", async () => {
    const spec = loadFixture(PROVES_FIXTURE);
    let seen: { filePath: string; content: string; binaryPath: string } | undefined;
    const runner: LeanRunner = async (input) => {
      seen = {
        filePath: input.filePath,
        content: readFileSync(input.filePath, "utf8"),
        binaryPath: input.binaryPath,
      };
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 3 };
    };
    const result = await runFormalCheck(spec, {
      toolchain: { available: true, binaryPath: "/mock/lean" },
      runner,
      now: () => "2026-12-19T00:00:00.000Z",
    });
    expect(seen?.binaryPath).toBe("/mock/lean");
    expect(seen?.filePath.endsWith(spec.id + ".Attempt.lean")).toBe(true);
    expect(seen?.content).toContain("exact h p hp");
    expect(result.status).toBe("verified");
    expect(result.verified).toBe(true);
    expect(result.reason).toContain("proof accepted");
    expect(result.lean?.exitCode).toBe(0);
    expect(result.generatedAt).toBe("2026-12-19T00:00:00.000Z");
  });

  it("reports unverified on non-zero exit with diagnostics", async () => {
    const spec = loadFixture(PROVES_FIXTURE);
    const runner: LeanRunner = async (): Promise<LeanExecResult> => ({
      exitCode: 1,
      stdout: "",
      stderr: "sample.lean:4:2: error: tactic failed",
      timedOut: false,
      durationMs: 2,
    });
    const result = await runFormalCheck(spec, {
      toolchain: { available: true, binaryPath: "/mock/lean" },
      runner,
    });
    expect(result.status).toBe("unverified");
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("error");
    expect(result.diagnostics.join(" ")).toContain("tactic failed");
  });

  it("reports unverified on timeout", async () => {
    const spec = loadFixture(PROVES_FIXTURE);
    const runner: LeanRunner = async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      durationMs: 50,
    });
    const result = await runFormalCheck(spec, {
      toolchain: { available: true, binaryPath: "/mock/lean" },
      runner,
      timeoutMs: 50,
    });
    expect(result.status).toBe("unverified");
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("timed out");
  });

  it("never verifies a proof attempt that still contains sorry", async () => {
    const spec = parseFormalTaskSpec({
      kind: "dirgha.formal-task.v1",
      id: "sorry-proof",
      property: { kind: "state_machine", name: "safety", description: "state safety" },
      lean: { proposition: "True", proof: "sorry" },
    });
    const runner: LeanRunner = async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      durationMs: 1,
    });
    const result = await runFormalCheck(spec, {
      toolchain: { available: true, binaryPath: "/mock/lean" },
      runner,
    });
    expect(result.status).toBe("unverified");
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("sorry");
  });

  it("reports unverified when the runner throws", async () => {
    const spec = loadFixture(PROVES_FIXTURE);
    const runner: LeanRunner = async () => {
      throw new Error("boom");
    };
    const result = await runFormalCheck(spec, {
      toolchain: { available: true, binaryPath: "/mock/lean" },
      runner,
    });
    expect(result.status).toBe("unverified");
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("boom");
  });
});

describe("counterexample evaluation and draft fix flow", () => {
  it("finds a reachable forbidden state deterministically", () => {
    const spec = loadFixture(COUNTEREXAMPLE_FIXTURE);
    const result = evaluateFormalSpec(spec);
    expect(result.status).toBe("unverified");
    expect(result.method).toBe("model_check");
    expect(result.counterexample?.trace).toEqual([
      "idle",
      "idle --acquire--> locked",
      "locked --acquire_again--> error",
    ]);
  });

  it("reports verified when no forbidden state is reachable", () => {
    const spec = parseFormalTaskSpec({
      kind: "dirgha.formal-task.v1",
      id: "safe-model",
      property: { kind: "state_machine", name: "safety", description: "safe states only" },
      model: {
        initial: "idle",
        transitions: [
          { from: "idle", to: "locked" },
          { from: "locked", to: "idle" },
        ],
        forbiddenStates: ["error"],
      },
    });
    const result = evaluateFormalSpec(spec);
    expect(result.status).toBe("verified");
    expect(result.counterexample).toBeUndefined();
  });

  it("reports unavailable when a spec has neither model nor counterexample", () => {
    const spec = parseFormalTaskSpec({
      kind: "dirgha.formal-task.v1",
      id: "no-model",
      property: { kind: "concurrency", name: "race", description: "no fixture data" },
    });
    expect(evaluateFormalSpec(spec).status).toBe("unavailable");
  });

  it("drafts a fix patch in an isolated worktree with pending approval and no push", async () => {
    const spec = loadFixture(COUNTEREXAMPLE_FIXTURE);
    const { repo } = makeGitRepo();
    const before = readFileSync(join(repo, "lock.ts"), "utf8");
    const artifact = await runFormalCounterexample(spec, {
      repo,
      now: () => "2026-12-19T00:00:00.000Z",
    });
    expect(artifact.status).toBe("unverified");
    expect(artifact.verified).toBe(false);
    expect(artifact.method).toBe("model_check");
    expect(artifact.counterexample?.summary).toContain("error");
    expect(artifact.draftFix?.status).toBe("draft");
    expect(artifact.draftFix?.autoPushed).toBe(false);
    expect(artifact.draftFix?.worktree?.isolated).toBe(true);
    expect(artifact.draftFix?.worktree?.removed).toBe(true);
    expect(artifact.draftFix?.approval.required).toBe(true);
    expect(artifact.draftFix?.approval.status).toBe("pending");
    expect(artifact.draftFix?.approval.tool).toBe("formal.apply_fix");
    expect(artifact.draftFix?.patch).toContain("+    if (this.held) return false;");
    const digest = createHash("sha256")
      .update(artifact.draftFix!.patch!, "utf8")
      .digest("hex");
    expect(artifact.draftFix?.patchSha256).toBe(digest);
    expect(artifact.draftFix?.approval.target).toBe(
      `formal:${spec.id}:${digest.slice(0, 16)}`,
    );
    // Source tree untouched, no leftover worktree, no branch, nothing pushed.
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toBe(before);
    expect(gitOut(["status", "--porcelain"], repo).trim()).toBe("");
    expect(gitOut(["worktree", "list", "--porcelain"], repo).match(/^worktree /gm)?.length).toBe(1);
    expect(gitOut(["ls-remote", "origin"], repo).trim()).toBe("");
    expect(gitOut(["branch", "--list"], repo).trim().split("\n")).toHaveLength(1);
  });

  it("refuses to apply without approval and applies only after an approved matching record", async () => {
    const spec = loadFixture(COUNTEREXAMPLE_FIXTURE);
    const { repo } = makeGitRepo();
    const artifact = await runFormalCounterexample(spec, { repo });
    const draft = artifact.draftFix!;
    expect(draft.status).toBe("draft");

    const pending = await applyFormalFix(
      artifact,
      {
        status: "pending",
        tool: "formal.apply_fix",
        target: draft.approval.target,
      },
      { repo },
    );
    expect(pending.applied).toBe(false);
    expect(pending.error).toBe("approval_required");
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toContain("export const lock");

    const wrongTool = await applyFormalFix(
      artifact,
      { status: "approved", tool: "other.tool", target: draft.approval.target },
      { repo },
    );
    expect(wrongTool.applied).toBe(false);
    expect(wrongTool.error).toBe("approval_tool_mismatch");

    const wrongTarget = await applyFormalFix(
      artifact,
      { status: "approved", tool: "formal.apply_fix", target: "formal:other:0000" },
      { repo },
    );
    expect(wrongTarget.applied).toBe(false);
    expect(wrongTarget.error).toBe("approval_target_mismatch");

    const tampered = {
      ...artifact,
      draftFix: { ...draft, patch: draft.patch!.replace("this.held = false", "this.held = true") },
    };
    const tamperedResult = await applyFormalFix(
      tampered,
      { status: "approved", tool: "formal.apply_fix", target: draft.approval.target },
      { repo },
    );
    expect(tamperedResult.applied).toBe(false);
    expect(tamperedResult.error).toBe("patch_digest_mismatch");

    const applied = await applyFormalFix(
      artifact,
      {
        status: "approved",
        tool: "formal.apply_fix",
        target: draft.approval.target,
        approvalId: "approval-1",
        decidedBy: "human",
      },
      { repo },
    );
    expect(applied.applied).toBe(true);
    expect(applied.autoPushed).toBe(false);
    expect(applied.approvalId).toBe("approval-1");
    expect(readFileSync(join(repo, "lock.ts"), "utf8")).toContain("if (this.held) return false;");
    // Applied as an uncommitted working-tree change; never committed or pushed.
    expect(gitOut(["status", "--porcelain"], repo).trim()).toBe("M lock.ts");
    expect(gitOut(["ls-remote", "origin"], repo).trim()).toBe("");
  });

  it("reports draft fix unavailable honestly outside a git repository", async () => {
    const spec = loadFixture(COUNTEREXAMPLE_FIXTURE);
    const dir = await mkdtemp(join(tmpdir(), "dirgha-formal-nogit-"));
    cleanupPaths.push(dir);
    const artifact = await runFormalCounterexample(spec, { repo: dir });
    expect(artifact.status).toBe("unverified");
    expect(artifact.draftFix?.status).toBe("unavailable");
    expect(artifact.draftFix?.reason).toContain("not a git repository");
    expect(artifact.draftFix?.autoPushed).toBe(false);
  });

  it("uses a fixture-provided counterexample when no finite model is present", () => {
    const spec = parseFormalTaskSpec({
      kind: "dirgha.formal-task.v1",
      id: "fixture-ce",
      property: { kind: "permission", name: "tenant_isolation", description: "tenant boundary" },
      counterexample: {
        summary: "tenant A can read tenant B document",
        trace: ["auth as tenant A", "GET /documents/doc-b"],
        expected: "403",
        actual: "200",
      },
    });
    const result = evaluateFormalSpec(spec);
    expect(result.status).toBe("unverified");
    expect(result.method).toBe("fixture_counterexample");
    expect(result.counterexample?.trace).toHaveLength(2);
    expect(result.counterexample?.actual).toBe("200");
  });
});

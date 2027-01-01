import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SessionStore } from "../session.js";
import {
  bindSessionWorktree,
  createSessionWorktree,
  defaultWorktreeBranch,
  parseWorktreeConfig,
  readSessionWorktree,
  resolveWorktreeRoot,
  sessionWorktree,
  worktreeSessionEntry,
} from "../session-worktree.js";

describe("session worktree config", () => {
  it("validates the worktree.directory block", () => {
    expect(parseWorktreeConfig(undefined)).toEqual({ config: {} });
    expect(parseWorktreeConfig({ directory: "  /tmp/wt  " })).toEqual({
      config: { directory: "/tmp/wt" },
    });
    expect("error" in parseWorktreeConfig([])).toBe(true);
    expect("error" in parseWorktreeConfig({ directory: "  " })).toBe(true);
    expect("error" in parseWorktreeConfig({ directory: 42 })).toBe(true);
  });

  it("resolves relative, ~ and default worktree roots", () => {
    expect(resolveWorktreeRoot("/repo")).toBe(resolve("/repo", ".dirgha/worktrees"));
    expect(resolveWorktreeRoot("/repo", { directory: ".worktrees" })).toBe(
      resolve("/repo", ".worktrees"),
    );
    expect(resolveWorktreeRoot("/repo", { directory: "/abs/wt" })).toBe("/abs/wt");
    expect(resolveWorktreeRoot("/repo", { directory: "~/wt" })).toContain("/wt");
  });

  it("creates the session's worktree with its own branch", () => {
    const calls: string[][] = [];
    const binding = createSessionWorktree({
      repoRoot: "/repo",
      sessionId: "Sess A",
      config: { directory: ".worktrees" },
      git: (args) => {
        calls.push(args);
        return "";
      },
    });
    expect(binding.branch).toBe("dirgha/session-sess-a");
    expect(binding.worktreePath).toBe(resolve("/repo", ".worktrees", "Sess-A"));
    expect(calls).toEqual([
      ["worktree", "add", "-b", "dirgha/session-sess-a", binding.worktreePath, "HEAD"],
    ]);
  });

  it("rejects an invalid branch name before calling git", () => {
    expect(() =>
      createSessionWorktree({
        repoRoot: "/repo",
        sessionId: "s1",
        branch: "bad branch",
        git: () => "",
      }),
    ).toThrow(/invalid worktree branch/);
    expect(defaultWorktreeBranch("S1")).toBe("dirgha/session-s1");
  });

  it("stores the binding in the session log and reads back the newest one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-wt-session-"));
    try {
      const store = new SessionStore(join(dir, "sessions"));
      const session = await store.create("sess-1");
      const first = {
        sessionId: "sess-1",
        repoRoot: "/repo",
        worktreePath: "/repo/.dirgha/worktrees/sess-1",
        branch: "dirgha/session-sess-1",
      };
      await bindSessionWorktree(session, first);
      expect(await sessionWorktree(session)).toEqual(first);

      const second = { ...first, worktreePath: "/repo/.dirgha/worktrees/sess-1b" };
      await session.append(worktreeSessionEntry(second, "2027-01-01T00:00:00.000Z"));
      expect(await sessionWorktree(session)).toEqual(second);
      expect(readSessionWorktree([])).toBeNull();
      session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a real git worktree under the configured directory", () => {
    const repo = mkdtempSync(join(tmpdir(), "dirgha-wt-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--allow-empty", "-q", "-m", "init"], { cwd: repo });
      const binding = createSessionWorktree({
        repoRoot: repo,
        sessionId: "sess-git",
        config: { directory: ".worktrees" },
      });
      expect(binding.worktreePath).toBe(join(resolve(repo), ".worktrees", "sess-git"));
      expect(existsSync(join(binding.worktreePath, ".git"))).toBe(true);
      const branch = execFileSync("git", ["-C", binding.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
      expect(branch).toBe("dirgha/session-sess-git");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

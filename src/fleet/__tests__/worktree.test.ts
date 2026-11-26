import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, mkdir, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import {
  slug,
  getRepoRoot,
  getHeadSha,
  createWorktree,
  destroyWorktree,
  listWorktrees,
  parseWorktreePorcelain,
  detachFromCleanup,
} from "../worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

describe("fleet worktree", () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-worktree-"));
    repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    await writeFile(join(repo, "README.md"), "# test\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("slug", () => {
    it("lowercases and hyphenates", () => {
      expect(slug("Fix: The Bug!")).toBe("fix-the-bug");
    });

    it("falls back to task for empty input", () => {
      expect(slug("")).toBe("task");
      expect(slug("***")).toBe("task");
    });

    it("bounds the length", () => {
      const out = slug("a".repeat(100), 10);
      expect(out).toHaveLength(10);
      expect(slug("ab-cd", 3)).toBe("ab-");
    });

    it("collapses runs of separators", () => {
      expect(slug("a___b   c")).toBe("a-b-c");
    });
  });

  describe("portable porcelain parser", () => {
    it("parses worktree blocks and strips refs/heads", () => {
      const stdout = [
        "worktree /repo",
        "HEAD 1111111111111111111111111111111111111111",
        "branch refs/heads/main",
        "",
        "worktree /repo/.fleet/fleet_goal_1",
        "HEAD 2222222222222222222222222222222222222222",
        "branch refs/heads/fleet/goal/1",
        "",
      ].join("\n");

      const out = parseWorktreePorcelain(stdout, "/repo");
      expect(out).toHaveLength(2);
      expect(out[0]).toMatchObject({
        path: "/repo",
        branch: "main",
        repoRoot: "/repo",
        baseCommit: "1111111111111111111111111111111111111111",
      });
      expect(out[1].branch).toBe("fleet/goal/1");
    });

    it("labels detached worktrees and skips blocks without a path", () => {
      const stdout = [
        "worktree /repo/detached",
        "HEAD 3333333333333333333333333333333333333333",
        "detached",
        "",
        "HEAD 4444444444444444444444444444444444444444",
        "",
      ].join("\n");

      const out = parseWorktreePorcelain(stdout, "/repo");
      expect(out).toHaveLength(1);
      expect(out[0].branch).toBe("(detached)");
    });

    it("returns an empty list for empty output", () => {
      expect(parseWorktreePorcelain("", "/repo")).toEqual([]);
    });
  });

  describe("repository discovery", () => {
    it("finds the root from a nested directory", async () => {
      const nested = join(repo, "src", "deep");
      await mkdir(nested, { recursive: true });
      const root = await getRepoRoot(nested);
      expect(root.endsWith("repo")).toBe(true);
    });

    it("fails with a clear message outside a repository", async () => {
      const outside = await mkdtemp(join(tmpdir(), "dirgha-no-repo-"));
      try {
        await expect(getRepoRoot(outside)).rejects.toThrow(
          /not inside a git repository/
        );
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("returns the HEAD sha", async () => {
      const sha = await getHeadSha(repo);
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
    });
  });

  describe("createWorktree", () => {
    it("creates a branch-backed worktree under the base directory", async () => {
      const handle = await createWorktree("fleet/goal/1", { repoRoot: repo });

      expect(handle.branch).toBe("fleet/goal/1");
      expect(handle.path).toBe(realpathSync.native(join(repo, ".fleet", "fleet_goal_1")));
      expect(existsSync(handle.path)).toBe(true);
      expect(existsSync(join(handle.path, "README.md"))).toBe(true);
      expect(handle.baseCommit).toMatch(/^[0-9a-f]{40}$/);

      const branches = git(repo, "branch", "--list", "fleet/goal/1");
      expect(branches).toContain("fleet/goal/1");

      await destroyWorktree(handle, true);
    });

    it("is idempotent when the worktree already exists", async () => {
      const first = await createWorktree("fleet/goal/2", { repoRoot: repo });
      const second = await createWorktree("fleet/goal/2", { repoRoot: repo });

      expect(second.path).toBe(first.path);
      expect(second.baseCommit).toBe(first.baseCommit);
      await expect(listWorktrees(repo)).resolves.toBeDefined();

      await destroyWorktree(first, true);
    });

    it("recovers from a stale branch ref left by a killed run", async () => {
      git(repo, "branch", "fleet/goal/3");
      const handle = await createWorktree("fleet/goal/3", { repoRoot: repo });

      expect(existsSync(handle.path)).toBe(true);
      expect(git(repo, "branch", "--list", "fleet/goal/3")).toContain(
        "fleet/goal/3"
      );

      await destroyWorktree(handle, true);
    });

    it("checks out an existing branch when reuseBranch is set", async () => {
      git(repo, "branch", "fleet/goal/4");
      const handle = await createWorktree("fleet/goal/4", {
        repoRoot: repo,
        reuseBranch: true,
      });

      expect(existsSync(handle.path)).toBe(true);

      await destroyWorktree(handle, true);
    });

    it("honours a custom base ref", async () => {
      git(repo, "checkout", "-b", "feature");
      await writeFile(join(repo, "feature.txt"), "x\n", "utf8");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "feature");
      const featureSha = git(repo, "rev-parse", "HEAD").trim();
      git(repo, "checkout", "main");

      const handle = await createWorktree("fleet/goal/5", {
        repoRoot: repo,
        base: "feature",
        worktreeBase: "wt",
      });

      expect(handle.path).toBe(realpathSync.native(join(repo, "wt", "fleet_goal_5")));
      expect(handle.baseCommit).toBe(featureSha);
      expect(existsSync(join(handle.path, "feature.txt"))).toBe(true);

      await destroyWorktree(handle, true);
    });

    it("symlinks node_modules into the worktree when the parent exists", async () => {
      const modules = join(repo, "node_modules");
      await mkdir(modules, { recursive: true });
      await writeFile(join(modules, "marker.txt"), "x", "utf8");

      const handle = await createWorktree("fleet/goal/6", { repoRoot: repo });

      const link = join(handle.path, "node_modules");
      expect(existsSync(link)).toBe(true);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);

      await destroyWorktree(handle, true);
    });
  });

  describe("listing and removing", () => {
    it("lists the primary worktree plus created ones", async () => {
      const handle = await createWorktree("fleet/goal/7", { repoRoot: repo });
      const all = await listWorktrees(repo);

      const paths = all.map((w) => w.path);
      expect(paths.some((p) => p === handle.path), JSON.stringify({ expected: handle.path, actual: paths })).toBe(true);
      expect(all.some((w) => w.branch === "main")).toBe(true);

      await destroyWorktree(handle, true);
    });

    it("returns an empty list outside a repository", async () => {
      const outside = await mkdtemp(join(tmpdir(), "dirgha-no-repo-"));
      try {
        expect(await listWorktrees(outside)).toEqual([]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("removes the directory and is safe to call twice", async () => {
      const handle = await createWorktree("fleet/goal/8", { repoRoot: repo });
      await destroyWorktree(handle, true);
      expect(existsSync(handle.path)).toBe(false);

      await expect(destroyWorktree(handle, true)).resolves.toBeUndefined();
    });

    it("detachFromCleanup accepts any handle", () => {
      expect(() =>
        detachFromCleanup({
          path: "/nope",
          branch: "b",
          repoRoot: "/nope",
          baseCommit: "0".repeat(40),
        })
      ).not.toThrow();
    });
  });
});

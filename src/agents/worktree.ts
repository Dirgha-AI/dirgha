/**
 * Workspace isolation for background agents that can write files.
 *
 * A write-capable background agent runs in its own detached git worktree so
 * parallel agents cannot race on the same working tree. The worktree lives
 * under `~/.dirgha/agents/worktrees/<repo>/<run-id>` and is removed when the
 * run finishes. Read-only agents skip isolation entirely.
 */

import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface AgentWorkspace {
  dir: string;
  cleanup(): Promise<void>;
}

export interface WorkspaceIsolator {
  create(input: { id: string; baseCwd: string }): Promise<AgentWorkspace>;
}

export class AgentWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentWorkspaceError";
  }
}

export type GitRunner = (args: string[], cwd: string) => string;

const defaultGitRunner: GitRunner = (args, cwd) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export interface GitWorktreeIsolatorOptions {
  /** Override the worktree parent directory (tests). */
  rootDir?: string;
  /** Injectable git runner (tests). */
  runGit?: GitRunner;
}

export class GitWorktreeIsolator implements WorkspaceIsolator {
  private readonly runGit: GitRunner;

  constructor(private readonly opts: GitWorktreeIsolatorOptions = {}) {
    this.runGit = opts.runGit ?? defaultGitRunner;
  }

  async create(input: { id: string; baseCwd: string }): Promise<AgentWorkspace> {
    let topLevel: string;
    try {
      topLevel = this.runGit(["rev-parse", "--show-toplevel"], input.baseCwd);
    } catch (error) {
      throw new AgentWorkspaceError(
        `cannot isolate agent ${input.id}: ${input.baseCwd} is not a git worktree ` +
          `(${error instanceof Error ? error.message.split("\n")[0] : String(error)})`,
      );
    }
    if (!topLevel) {
      throw new AgentWorkspaceError(
        `cannot isolate agent ${input.id}: git did not report a repository root`,
      );
    }
    const root =
      this.opts.rootDir ??
      join(homedir(), ".dirgha", "agents", "worktrees", sanitize(basename(topLevel)));
    const dir = join(root, sanitize(input.id));
    try {
      this.runGit(["worktree", "add", "--detach", dir, "HEAD"], topLevel);
    } catch (error) {
      throw new AgentWorkspaceError(
        `cannot create worktree for agent ${input.id}: ${
          error instanceof Error ? error.message.split("\n")[0] : String(error)
        }`,
      );
    }
    return {
      dir,
      cleanup: async () => {
        try {
          this.runGit(["worktree", "remove", "--force", dir], topLevel);
        } catch {
          // Best effort: a prune will collect an orphaned worktree later.
        }
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);
}

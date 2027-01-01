/**
 * Session worktree binding (X-18).
 *
 * A session can be bound to its own git worktree so parallel sessions do not
 * share a working tree. The worktree root comes from `worktree.directory`
 * in the user config (relative paths resolve against the repository root;
 * `~` expands to the home directory), falling back to
 * `<repo>/.dirgha/worktrees`. The binding is stored as a `system` entry in
 * the session log (`event: "worktree_session_bound"`), and the last binding
 * wins on replay.
 */

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Session, SessionEntry } from "./session.js";

export const SESSION_WORKTREE_EVENT = "worktree_session_bound";

export interface WorktreeConfig {
  directory?: string;
}

export interface SessionWorktreeBinding {
  sessionId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
}

export type WorktreeGitRunner = (args: string[], cwd: string) => string;

const defaultGitRunner: WorktreeGitRunner = (args, cwd) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** Validate the `worktree` config block; an omitted block yields defaults. */
export function parseWorktreeConfig(
  raw: unknown,
): { config: WorktreeConfig } | { error: string } {
  if (raw === undefined || raw === null) return { config: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "worktree config must be an object" };
  }
  const directory = (raw as Record<string, unknown>).directory;
  if (directory === undefined) return { config: {} };
  if (typeof directory !== "string" || !directory.trim()) {
    return { error: "worktree.directory must be a non-empty string" };
  }
  if (directory.includes("\0")) {
    return { error: "worktree.directory must not contain a NUL byte" };
  }
  return { config: { directory: directory.trim() } };
}

/** Resolve the configured worktree parent directory for a repository. */
export function resolveWorktreeRoot(
  repoRoot: string,
  config: WorktreeConfig = {},
): string {
  const configured = config.directory?.trim();
  if (!configured) return join(resolve(repoRoot), ".dirgha", "worktrees");
  const expanded = configured.startsWith("~/")
    ? join(homedir(), configured.slice(2))
    : configured;
  return isAbsolute(expanded) ? expanded : resolve(repoRoot, expanded);
}

/** Default branch name for a session's worktree. */
export function defaultWorktreeBranch(sessionId: string): string {
  const slug =
    sessionId
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "session";
  return `dirgha/session-${slug}`;
}

/** The session-log entry that records a binding. */
export function worktreeSessionEntry(
  binding: SessionWorktreeBinding,
  ts: string = new Date().toISOString(),
): SessionEntry {
  return {
    type: "system",
    ts,
    event: SESSION_WORKTREE_EVENT,
    data: { ...binding },
  };
}

/** Read the newest worktree binding from a session log, if any. */
export function readSessionWorktree(
  entries: readonly SessionEntry[],
): SessionWorktreeBinding | null {
  let found: SessionWorktreeBinding | null = null;
  for (const entry of entries) {
    if (entry.type !== "system" || entry.event !== SESSION_WORKTREE_EVENT) {
      continue;
    }
    const data = entry.data;
    if (!data) continue;
    const { sessionId, repoRoot, worktreePath, branch } = data;
    if (
      typeof sessionId === "string" &&
      typeof repoRoot === "string" &&
      typeof worktreePath === "string" &&
      typeof branch === "string"
    ) {
      found = { sessionId, repoRoot, worktreePath, branch };
    }
  }
  return found;
}

export interface CreateSessionWorktreeInput {
  repoRoot: string;
  sessionId: string;
  config?: WorktreeConfig;
  branch?: string;
  git?: WorktreeGitRunner;
}

/** Create the session's git worktree and return its binding. */
export function createSessionWorktree(
  input: CreateSessionWorktreeInput,
): SessionWorktreeBinding {
  const git = input.git ?? defaultGitRunner;
  const sessionDir =
    input.sessionId.replace(/[^A-Za-z0-9._-]/g, "-") || "session";
  const root = resolveWorktreeRoot(input.repoRoot, input.config);
  const worktreePath = join(root, sessionDir);
  const branch = input.branch?.trim() || defaultWorktreeBranch(input.sessionId);
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) {
    throw new Error(`invalid worktree branch name: ${branch}`);
  }
  git(["worktree", "add", "-b", branch, worktreePath, "HEAD"], input.repoRoot);
  return {
    sessionId: input.sessionId,
    repoRoot: resolve(input.repoRoot),
    worktreePath,
    branch,
  };
}

/** Append the binding to the session log (the session's worktree config). */
export async function bindSessionWorktree(
  session: Pick<Session, "append">,
  binding: SessionWorktreeBinding,
  ts?: string,
): Promise<void> {
  await session.append(worktreeSessionEntry(binding, ts));
}

/** The session's bound worktree, read back from its log. */
export async function sessionWorktree(
  session: Pick<Session, "replayAll">,
): Promise<SessionWorktreeBinding | null> {
  return readSessionWorktree(await session.replayAll());
}

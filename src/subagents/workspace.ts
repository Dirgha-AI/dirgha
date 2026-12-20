/**
 * Isolated per-child workspaces for sub-agent execution.
 *
 * Every child gets its own directory tree:
 *
 *   <root>/workspace   — git worktree (preferred) or temp copy of source
 *   <root>/home        — private HOME for the child
 *   <root>/tmp         — private TMPDIR/TEMP/TMP for the child
 *   <root>/sessions    — private session JSONL store for the child
 *
 * The workspace root lives outside the parent repository (default: OS temp
 * dir), so creating and destroying child workspaces never dirties the parent
 * worktree. Git worktrees get a unique branch off the source HEAD and are
 * removed together with that branch on cleanup.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { safeEnvironment } from "../utils/env.js";

const pexec = promisify(execFile);

export type WorkspaceKind = "git-worktree" | "temp-copy";

export interface CreateWorkspaceOptions {
  /** Unique-ish identifier used in directory and branch names. */
  id: string;
  /** Parent repository or plain directory to isolate from. */
  sourceDir: string;
  /** auto (default): git worktree when possible, otherwise temp copy. */
  mode?: "auto" | "worktree" | "copy";
  /** Base ref for the worktree branch (default HEAD). */
  baseRef?: string;
  /** Directory under which the private child root is created. Default OS tmpdir. */
  workspaceRoot?: string;
}

export interface IsolatedWorkspace {
  id: string;
  kind: WorkspaceKind;
  /** Private root containing workspace/, home/, tmp/, sessions/. */
  root: string;
  /** Child working directory (git worktree or copied tree). */
  path: string;
  homeDir: string;
  tmpDir: string;
  sessionDir: string;
  branch?: string;
  repoRoot?: string;
  baseCommit?: string;
  /** Idempotent cleanup: removes worktree + branch and the whole private root. */
  cleanup(): Promise<void>;
  /** True once cleanup() has completed. */
  readonly cleaned: boolean;
}

function sanitizeId(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 32);
  return slug || "child";
}

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return pexec("git", args, {
    cwd,
    env: { ...safeEnvironment(), GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function gitTopLevel(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await git(dir, ["rev-parse", "--show-toplevel"]);
    const root = stdout.trim();
    return root || undefined;
  } catch {
    return undefined;
  }
}

async function copySource(sourceDir: string, targetDir: string): Promise<void> {
  const skip = new Set([".git", "node_modules", ".fleet"]);
  await cp(sourceDir, targetDir, {
    recursive: true,
    filter: (src) => {
      const base = src.split(/[\\/]/).pop() ?? "";
      return !skip.has(base);
    },
  });
}

export async function createIsolatedWorkspace(
  opts: CreateWorkspaceOptions,
): Promise<IsolatedWorkspace> {
  const base = opts.workspaceRoot ?? tmpdir();
  await mkdir(base, { recursive: true });
  const safeId = sanitizeId(opts.id);
  const root = await mkdtemp(join(base, `dirgha-child-${safeId}-`));
  const path = join(root, "workspace");
  const homeDir = join(root, "home");
  const tmpDir = join(root, "tmp");
  const sessionDir = join(root, "sessions");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(tmpDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
  ]);

  const mode = opts.mode ?? "auto";
  let kind: WorkspaceKind = "temp-copy";
  let branch: string | undefined;
  let repoRoot: string | undefined;
  let baseCommit: string | undefined;

  if (mode !== "copy") {
    const detected = await gitTopLevel(opts.sourceDir);
    if (detected) {
      const ref = opts.baseRef ?? "HEAD";
      const sha = (await git(detected, ["rev-parse", ref])).stdout.trim();
      const unique = `${safeId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      branch = `subagent/${unique}`;
      try {
        await git(detected, ["worktree", "add", "-b", branch, path, ref]);
        kind = "git-worktree";
        repoRoot = detected;
        baseCommit = sha;
      } catch (err) {
        if (mode === "worktree") {
          await rm(root, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
        // Fall back to a private copy if git refuses (bare repo, locks, etc.).
        await rm(path, { recursive: true, force: true }).catch(() => {});
        branch = undefined;
      }
    } else if (mode === "worktree") {
      await rm(root, { recursive: true, force: true }).catch(() => {});
      throw new Error(`createIsolatedWorkspace: ${opts.sourceDir} is not a git repository`);
    }
  }

  if (kind === "temp-copy") {
    await copySource(opts.sourceDir, path);
  }

  let cleaned = false;
  const workspace: IsolatedWorkspace = {
    id: safeId,
    kind,
    root,
    path,
    homeDir,
    tmpDir,
    sessionDir,
    branch,
    repoRoot,
    baseCommit,
    get cleaned() {
      return cleaned;
    },
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (kind === "git-worktree" && repoRoot) {
        try {
          await git(repoRoot, ["worktree", "remove", "--force", path]);
        } catch {
          await rm(path, { recursive: true, force: true }).catch(() => {});
          try {
            await git(repoRoot, ["worktree", "prune", "--expire=now"]);
          } catch {
            /* best effort */
          }
        }
        if (branch) {
          try {
            await git(repoRoot, ["branch", "-D", branch]);
          } catch {
            /* best effort */
          }
        }
      }
      await rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
  return workspace;
}

/* --------------------------------------------------------------------------
 * Environment allowlist
 * -------------------------------------------------------------------------- */

/**
 * Only these parent environment variables may cross into a child process.
 * Deliberately excludes SSH agents, XDG paths, NODE_OPTIONS, and anything
 * that could carry a credential.
 */
export const ISOLATED_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_ENV",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

const SENSITIVE_KEY_RE =
  /(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_KEY|AUTH)(?:$|_)|^(?:AWS|OPENAI|ANTHROPIC|DEEPSEEK|NVIDIA|GOOGLE_AI|COHERE|GROQ|TOGETHER|HUGGINGFACE|REPLICATE|FAL|AZURE_OPENAI)_/i;

/** True when a key looks like it could carry a credential. */
export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/**
 * Build the child's environment from an allowlist. HOME and all temp
 * variables point inside the child's private root; PWD points at its
 * workspace. Parent secrets and arbitrary variables never pass through.
 */
export function buildIsolatedEnvironment(
  workspace: Pick<IsolatedWorkspace, "path" | "homeDir" | "tmpDir">,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ISOLATED_ENV_ALLOWLIST) {
    const value = baseEnv[key];
    if (value === undefined) continue;
    if (isSensitiveEnvKey(key)) continue;
    out[key] = value;
  }
  out.HOME = workspace.homeDir;
  out.TMPDIR = workspace.tmpDir;
  out.TEMP = workspace.tmpDir;
  out.TMP = workspace.tmpDir;
  out.PWD = workspace.path;
  return out;
}

/* --------------------------------------------------------------------------
 * Diff helpers (arena)
 * -------------------------------------------------------------------------- */

export interface WorkspaceDiff {
  diff: string;
  changedFiles: string[];
}

/**
 * Capture all changes in a git-worktree workspace (including untracked files)
 * relative to its fork-point commit, without touching the parent worktree.
 * Non-git workspaces return an empty diff.
 */
export async function collectWorkspaceDiff(
  workspace: IsolatedWorkspace,
): Promise<WorkspaceDiff> {
  if (workspace.kind !== "git-worktree" || !workspace.baseCommit) {
    return { diff: "", changedFiles: [] };
  }
  if (!existsSync(workspace.path)) return { diff: "", changedFiles: [] };
  await git(workspace.path, ["add", "-A"]);
  const { stdout: diff } = await git(workspace.path, [
    "diff",
    "--cached",
    workspace.baseCommit,
    "--",
  ]);
  const { stdout: names } = await git(workspace.path, [
    "diff",
    "--cached",
    "--name-only",
    workspace.baseCommit,
    "--",
  ]);
  return {
    diff,
    changedFiles: names
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/**
 * git/worktrees.ts — task-scoped git worktrees with explicit isolation.
 *
 * One task branch maps to exactly one checkout under
 * `<repo-root>/<worktreeBase>/<slug>`. The helpers below add two guarantees
 * on top of the low-level fleet worktree lifecycle:
 *
 *   1. A path is never silently reused for a different branch. The fleet
 *      primitive is idempotent by path, which is right for a retried run but
 *      wrong when two task names slug to the same directory.
 *   2. A branch is never checked out in two worktrees at once.
 *
 * Each worktree keeps its own working tree, index, HEAD and untracked files;
 * nothing in this module copies mutable state between them.
 */

import { realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { WorktreeHandle } from '../fleet/types.js';
import {
  createWorktree,
  destroyWorktree,
  detachFromCleanup,
  listWorktrees,
} from '../fleet/worktree.js';

/** Default directory, relative to the repository root, for task worktrees. */
export const DEFAULT_TASK_WORKTREE_BASE = '.dirgha/worktrees';

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export class WorktreeIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeIsolationError';
  }
}

export interface CreateTaskWorktreeOptions {
  repoRoot: string;
  branch: string;
  /** Base ref for a new branch. Default: HEAD. */
  base?: string;
  worktreeBase?: string;
  /** Check out an existing branch instead of creating it. */
  reuseBranch?: boolean;
  /** Keep the worktree after this process exits (default false: auto-clean). */
  keepOnExit?: boolean;
}

/**
 * Create (or return) the single worktree for `branch`.
 *
 * Throws `WorktreeIsolationError` if the target directory already belongs to
 * another branch, or if the branch is checked out somewhere else.
 */
export async function createTaskWorktree(
  options: CreateTaskWorktreeOptions,
): Promise<WorktreeHandle> {
  const worktreeBase = options.worktreeBase ?? DEFAULT_TASK_WORKTREE_BASE;
  const repoRoot = canonical(options.repoRoot);
  const targetPath = canonical(join(repoRoot, worktreeBase, options.branch.replace(/\//g, '_')));
  const existing = await listWorktrees(repoRoot);

  const pathOwner = existing.find((worktree) => canonical(worktree.path) === targetPath);
  if (pathOwner && pathOwner.branch !== options.branch) {
    throw new WorktreeIsolationError(
      `Refusing to reuse ${targetPath}: it is checked out on '${pathOwner.branch}', not '${options.branch}'.`,
    );
  }

  const branchOwner = existing.find(
    (worktree) => worktree.branch === options.branch && canonical(worktree.path) !== targetPath,
  );
  if (branchOwner) {
    throw new WorktreeIsolationError(
      `Branch '${options.branch}' is already checked out at ${branchOwner.path}; remove it before creating another worktree.`,
    );
  }

  const handle = await createWorktree(options.branch, {
    repoRoot,
    base: options.base,
    worktreeBase,
    reuseBranch: options.reuseBranch,
  });
  if (options.keepOnExit) detachFromCleanup(handle);
  return handle;
}

/** List only the task worktrees under `worktreeBase` (never the primary tree). */
export async function listTaskWorktrees(
  repoRoot: string,
  worktreeBase: string = DEFAULT_TASK_WORKTREE_BASE,
): Promise<WorktreeHandle[]> {
  const base = canonical(join(canonical(repoRoot), worktreeBase));
  const all = await listWorktrees(repoRoot);
  return all.filter((worktree) => {
    const path = canonical(worktree.path);
    return path === base || path.startsWith(base + sep);
  });
}

export interface RemoveTaskWorktreeOptions {
  /** Discard uncommitted changes (default false: git refuses a dirty tree). */
  force?: boolean;
}

/** Remove one task worktree; the branch ref is left for the caller. */
export async function removeTaskWorktree(
  handle: WorktreeHandle,
  options: RemoveTaskWorktreeOptions = {},
): Promise<void> {
  await destroyWorktree(handle, options.force ?? false);
}

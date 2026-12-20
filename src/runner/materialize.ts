/**
 * File and worktree materialization for runner workspaces.
 *
 * Every path is resolved against the workspace root and must stay inside
 * it: absolute paths, `..` escapes, and writes through an existing symlink
 * are refused before any file is touched. Worktrees are validated the same
 * way and can only be used when they live under an explicitly allowed
 * root, so a caller cannot point a run at `/etc` by naming it a worktree.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { RunnerFile } from "./iface.js";

export class MaterializeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaterializeError";
  }
}

/** True when `child` is inside `root` (or equal to it). */
export function isWithinRoot(root: string, child: string): boolean {
  const rel = relative(resolve(root), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve `candidate` inside `root`, refusing absolute paths, `..`
 * escapes and symlinked components that leave the root.
 */
export function resolveInsideRoot(root: string, candidate: string): string {
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new MaterializeError("path must be a non-empty string");
  }
  if (candidate.includes("\0")) {
    throw new MaterializeError(`path contains a NUL byte: ${JSON.stringify(candidate)}`);
  }
  if (isAbsolute(candidate)) {
    throw new MaterializeError(`absolute paths are not allowed: ${candidate}`);
  }
  const normalized = normalize(candidate);
  if (normalized === ".." || normalized.startsWith(`..${sep}`)) {
    throw new MaterializeError(`path escapes the workspace: ${candidate}`);
  }
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, normalized);
  if (!isWithinRoot(rootResolved, target)) {
    throw new MaterializeError(`path escapes the workspace: ${candidate}`);
  }

  // Walk existing ancestors: a symlink inside the workspace must not
  // redirect the write outside it.
  let probe = target;
  while (!existsSync(probe) && probe !== rootResolved) {
    probe = dirname(probe);
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    const realRoot = existsSync(rootResolved) ? realpathSync(rootResolved) : rootResolved;
    if (!isWithinRoot(realRoot, realProbe)) {
      throw new MaterializeError(
        `path resolves outside the workspace through a symlink: ${candidate}`,
      );
    }
  }
  return target;
}

/** Create (if needed) and return the run workspace directory. */
export function createRunWorkspace(workspaceRoot: string, runId: string): string {
  const dir = join(workspaceRoot, runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Remove a run workspace. Idempotent. */
export function removeRunWorkspace(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Write files into the workspace. Returns the written relative paths.
 * All paths are validated before the first write, so a bad entry writes
 * nothing.
 */
export function materializeFiles(
  workspace: string,
  files: readonly RunnerFile[],
): string[] {
  const planned = files.map((file) => ({
    file,
    target: resolveInsideRoot(workspace, file.path),
  }));
  const written: string[] = [];
  for (const { file, target } of planned) {
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
      throw new MaterializeError(`refusing to write through a symlink: ${file.path}`);
    }
    writeFileSync(target, file.content);
    if (file.mode !== undefined) chmodSync(target, file.mode);
    written.push(file.path);
  }
  return written;
}

export interface ResolveWorktreeOptions {
  /** Roots a worktree may live under. */
  allowedRoots: readonly string[];
  /** Must already exist and be a directory. */
  worktree: string;
}

/**
 * Validate and canonicalize an existing worktree path. Refuses anything
 * outside the allowed roots (after symlink resolution), so "use this
 * worktree" cannot become "run in the host's home directory".
 */
export function resolveWorktree(opts: ResolveWorktreeOptions): string {
  if (!existsSync(opts.worktree)) {
    throw new MaterializeError(`worktree does not exist: ${opts.worktree}`);
  }
  const real = realpathSync(opts.worktree);
  if (!lstatSync(real).isDirectory()) {
    throw new MaterializeError(`worktree is not a directory: ${opts.worktree}`);
  }
  const allowed = opts.allowedRoots.some((root) => {
    const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
    return isWithinRoot(realRoot, real);
  });
  if (!allowed) {
    throw new MaterializeError(
      `worktree ${opts.worktree} is outside the allowed roots (${opts.allowedRoots.join(", ")})`,
    );
  }
  return real;
}

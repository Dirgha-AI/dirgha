import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

export interface AddDirResult {
  ok: boolean;
  roots: string[];
  error?: string;
}

/**
 * Resolve and validate repeatable `--add-dir <dir>` values against cwd.
 * Missing paths and files are rejected before any tool runs.
 */
export function resolveAddDirs(cwd: string, raw: readonly string[]): AddDirResult {
  const base = resolve(cwd);
  let realBase = base;
  try {
    realBase = realpathSync(base);
  } catch {
    // Keep the resolved path when the platform cannot realpath the base.
  }
  const roots: string[] = [];
  for (const entry of raw) {
    if (!entry || entry.startsWith("-")) {
      return { ok: false, roots: [], error: "--add-dir requires a directory path" };
    }
    const abs = resolve(base, entry);
    let stats;
    try {
      stats = statSync(abs);
    } catch {
      return { ok: false, roots: [], error: `--add-dir: directory not found: ${entry}` };
    }
    if (!stats.isDirectory()) {
      return { ok: false, roots: [], error: `--add-dir: not a directory: ${entry}` };
    }
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {
      // Keep the resolved path when the platform cannot realpath it.
    }
    if (real !== realBase && !roots.includes(real)) roots.push(real);
  }
  return { ok: true, roots };
}

/** The primary workspace plus any `--add-dir` roots, deduplicated. */
export function workspaceRoots(cwd: string, extra: readonly string[] = []): string[] {
  const base = resolve(cwd);
  const roots = [base];
  for (const root of extra) {
    const abs = resolve(base, root);
    if (!roots.includes(abs)) roots.push(abs);
  }
  return roots;
}

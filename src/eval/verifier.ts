// Licensed under the Apache License, Version 2.0.
/**
 * Artifact and command verifiers for eval tasks.
 *
 * `verifyArtifact` checks a file the agent was asked to produce: it must
 * resolve inside the task root, exist, be a regular file, and satisfy the
 * optional content constraints. `verifyCommand` runs a developer-supplied
 * acceptance command in the task root and reports its output instead of
 * throwing. Both are deliberately non-throwing so a failed check becomes an
 * `EvalResult` reason rather than an exception.
 */

import { exec } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface ArtifactCheck {
  path: string;
  containsAnyOf?: string[];
  excludes?: string[];
}

export interface VerifyResult {
  ok: boolean;
  reason: string;
}

export interface CommandVerifyResult extends VerifyResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** True when `target` is `root` itself or lives under it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function verifyArtifact(root: string, check: ArtifactCheck): Promise<VerifyResult> {
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, check.path);
  if (!isInside(rootAbs, target)) {
    return { ok: false, reason: `artifact path escapes root: ${check.path}` };
  }

  const info = await stat(target).catch(() => undefined);
  if (!info) {
    return { ok: false, reason: `artifact missing: ${check.path}` };
  }
  if (!info.isFile()) {
    return { ok: false, reason: `artifact is not a file: ${check.path}` };
  }

  // A symlink placed inside the root can still point outside it; compare the
  // resolved real paths before reading any content.
  const real = await Promise.all([realpath(rootAbs), realpath(target)]).catch(() => undefined);
  if (!real) {
    return { ok: false, reason: `artifact missing: ${check.path}` };
  }
  if (!isInside(real[0], real[1])) {
    return { ok: false, reason: `artifact path escapes root: ${check.path}` };
  }

  const content = await readFile(target, 'utf8').catch(() => undefined);
  if (content === undefined) {
    return { ok: false, reason: `artifact unreadable: ${check.path}` };
  }

  const contains = check.containsAnyOf ?? [];
  if (contains.length > 0 && !contains.some(token => content.includes(token))) {
    return { ok: false, reason: `artifact lacks any of: ${contains.join(', ')}` };
  }

  for (const token of check.excludes ?? []) {
    if (content.includes(token)) {
      return { ok: false, reason: `artifact contains forbidden token: ${token}` };
    }
  }

  return { ok: true, reason: 'artifact passed' };
}

export async function verifyCommand(
  root: string,
  command: string,
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<CommandVerifyResult> {
  const timeoutMs = opts?.timeoutMs;
  return await new Promise<CommandVerifyResult>(settle => {
    exec(
      command,
      {
        cwd: root,
        timeout: typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : undefined,
        env: opts?.env ?? process.env,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const err = String(stderr ?? '');
        if (!error) {
          settle({ ok: true, reason: 'command passed', exitCode: 0, stdout: out, stderr: err });
          return;
        }
        const errorCode = error.code as number | string | undefined;
        const timedOut = error.killed === true || errorCode === 'ETIMEDOUT';
        const exitCode = timedOut ? 124 : typeof errorCode === 'number' ? errorCode : 1;
        const reason = timedOut
          ? `command timed out after ${timeoutMs}ms`
          : `command failed with exit code ${exitCode}`;
        settle({ ok: false, reason, exitCode, stdout: out, stderr: err });
      },
    );
  });
}

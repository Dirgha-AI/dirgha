// Licensed under the Apache License, Version 2.0.
/**
 * Artifact and command verifiers for eval tasks.
 *
 * `verifyArtifact` checks a file the agent was asked to produce: it must
 * resolve inside the task root, be a single-linked regular file, and satisfy
 * the optional content constraints. The read is capped so a model under test
 * cannot exhaust memory with a huge artifact. `verifyCommand` runs a
 * developer-supplied acceptance command in the task root with a minimal
 * environment and its own process group, then reports the output instead of
 * throwing. Both are deliberately non-throwing so a failed check becomes an
 * `EvalResult` reason rather than an exception.
 *
 * Trust boundary: the acceptance command is trusted code supplied by the
 * suite. The task root is a working directory, not a containment boundary, so
 * a suite must be treated like code you would run yourself.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ArtifactCheck } from './types.js';

/** The canonical artifact-check shape lives in `types.ts`; kept here for compatibility. */
export type { ArtifactCheck };

export interface VerifyResult {
  ok: boolean;
  reason: string;
}

export interface CommandVerifyResult extends VerifyResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Default cap on how much artifact content is read into memory: 10 MiB. */
export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;

/** Cap on each captured command stream, matching the old `exec` maxBuffer. */
const MAX_COMMAND_OUTPUT_BYTES = 10 * 1024 * 1024;

/** Environment keys a child gets by default; `opts.env` overrides them. */
const MINIMAL_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR'] as const;

/** True when `target` is `root` itself or lives under it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveMaxBytes(maxBytes: number | undefined): number {
  return typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.floor(maxBytes)
    : MAX_ARTIFACT_BYTES;
}

/**
 * Read at most `maxBytes` from an already-open handle. `stat` rejects an
 * oversized file up front, and the running total covers a file that grows
 * while it is being read.
 */
async function readCapped(
  handle: FileHandle,
  maxBytes: number,
): Promise<{ content?: string; exceeded: boolean }> {
  const info = await handle.stat();
  if (info.size > maxBytes) {
    return { exceeded: true };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) {
      break;
    }
    total += bytesRead;
    if (total > maxBytes) {
      return { exceeded: true };
    }
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
  }
  return { content: Buffer.concat(chunks).toString('utf8'), exceeded: false };
}

export async function verifyArtifact(root: string, check: ArtifactCheck): Promise<VerifyResult> {
  const rootAbs = resolve(root);
  const target = resolve(rootAbs, check.path);
  if (!isInside(rootAbs, target)) {
    return { ok: false, reason: `artifact path escapes root: ${check.path}` };
  }

  const rootReal = await realpath(rootAbs).catch(() => undefined);
  if (!rootReal) {
    return { ok: false, reason: `artifact missing: ${check.path}` };
  }

  // lstat does not follow the final component: symlinks, FIFOs and devices are
  // rejected instead of read, and a hardlink is visible as nlink > 1.
  const info = await lstat(target).catch(() => undefined);
  if (!info) {
    return { ok: false, reason: `artifact missing: ${check.path}` };
  }
  if (!info.isFile()) {
    if (info.isSymbolicLink()) {
      const linked = await realpath(target).catch(() => undefined);
      if (linked && !isInside(rootReal, linked)) {
        return { ok: false, reason: `artifact path escapes root: ${check.path}` };
      }
    }
    return { ok: false, reason: `artifact is not a file: ${check.path}` };
  }
  if (info.nlink > 1) {
    return { ok: false, reason: `artifact has multiple hard links: ${check.path}` };
  }

  // O_NOFOLLOW closes the symlink race and O_NONBLOCK keeps a FIFO swapped in
  // after the lstat from blocking the open. Windows does not support either
  // flag; the lstat checks above still apply there.
  const posixFlags =
    process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(target, constants.O_RDONLY | posixFlags).catch(() => undefined);
  if (!handle) {
    return { ok: false, reason: `artifact unreadable: ${check.path}` };
  }

  try {
    // Re-check the opened inode rather than the path: the path may have been
    // swapped between lstat and open.
    const opened = await handle.stat();
    if (!opened.isFile()) {
      return { ok: false, reason: `artifact is not a file: ${check.path}` };
    }
    if (opened.nlink > 1) {
      return { ok: false, reason: `artifact has multiple hard links: ${check.path}` };
    }
    if (opened.dev !== info.dev || opened.ino !== info.ino) {
      return { ok: false, reason: `artifact changed while verifying: ${check.path}` };
    }
    const real = await realpath(target).catch(() => undefined);
    if (!real || !isInside(rootReal, real)) {
      return { ok: false, reason: `artifact path escapes root: ${check.path}` };
    }

    const maxBytes = resolveMaxBytes(check.maxBytes);
    const read = await readCapped(handle, maxBytes).catch(() => undefined);
    if (!read) {
      return { ok: false, reason: `artifact unreadable: ${check.path}` };
    }
    if (read.exceeded) {
      return { ok: false, reason: `artifact exceeds ${maxBytes} byte limit: ${check.path}` };
    }
    const content = read.content ?? '';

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
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Build the child environment: only the keys a command needs to run, plus
 * whatever the caller explicitly overrides. Host secrets are not inherited.
 */
function childEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (env.TMPDIR === undefined) {
    env.TMPDIR = tmpdir();
  }
  if (overrides) {
    Object.assign(env, overrides);
  }
  return env;
}

/**
 * Kill the child and everything in its process group. On POSIX the child is a
 * group leader (`detached: true`), so `-pid` reaches grandchildren; Windows
 * has no negative-PGID kill, so `taskkill /T /F` reaps the tree instead.
 */
function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

export async function verifyCommand(
  root: string,
  command: string,
  opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<CommandVerifyResult> {
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
  return await new Promise<CommandVerifyResult>(settle => {
    let settled = false;
    const finish = (result: CommandVerifyResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      settle(result);
    };

    const child = spawn(command, {
      cwd: root,
      env: childEnv(opts?.env),
      // T-74 (accept): the command is a trusted eval-suite/benchmark shell
      // expression, the same trust boundary as `dirgha verify --accept`. It
      // runs in the task root with a minimal environment, capped output and a
      // process-group kill on timeout, and is never built from model output.
      shell: true,
      // Own process group on POSIX so a timeout can kill grandchildren too.
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputExceeded = false;

    const collect =
      (chunks: Buffer[], stream: 'stdout' | 'stderr') =>
      (chunk: Buffer): void => {
        if (outputExceeded) {
          return;
        }
        const used = stream === 'stdout' ? stdoutBytes : stderrBytes;
        const remaining = MAX_COMMAND_OUTPUT_BYTES - used;
        if (remaining <= 0) {
          outputExceeded = true;
          killProcessGroup(child);
          return;
        }
        const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
        chunks.push(Buffer.from(slice));
        if (stream === 'stdout') {
          stdoutBytes += slice.length;
        } else {
          stderrBytes += slice.length;
        }
        if (chunk.length > remaining) {
          outputExceeded = true;
          killProcessGroup(child);
        }
      };

    child.stdout?.on('data', collect(stdout, 'stdout'));
    child.stderr?.on('data', collect(stderr, 'stderr'));

    let timeoutFired = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timeoutFired = true;
            killProcessGroup(child);
          }, timeoutMs);

    child.on('error', error => {
      if (timer) {
        clearTimeout(timer);
      }
      const code = (error as NodeJS.ErrnoException).code;
      finish({
        ok: false,
        reason: `command failed to start: ${error.message}`,
        exitCode: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });

    child.on('close', (code, signal) => {
      if (timer) {
        clearTimeout(timer);
      }
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (outputExceeded) {
        finish({
          ok: false,
          reason: `command output exceeded ${MAX_COMMAND_OUTPUT_BYTES} bytes`,
          exitCode: 1,
          stdout: out,
          stderr: err,
        });
        return;
      }
      if (code === 0 && signal === null) {
        finish({ ok: true, reason: 'command passed', exitCode: 0, stdout: out, stderr: err });
        return;
      }
      // A timed-out child is killed, so it closes with a signal and no code.
      const timedOut = timeoutFired && code === null;
      const exitCode = timedOut ? 124 : typeof code === 'number' ? code : 1;
      finish({
        ok: false,
        reason: timedOut
          ? `command timed out after ${timeoutMs}ms`
          : `command failed with exit code ${exitCode}`,
        exitCode,
        stdout: out,
        stderr: err,
      });
    });
  });
}

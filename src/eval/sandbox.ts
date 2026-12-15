/**
 * Sandboxed working directories for eval runs: throwaway temp dirs, path
 * containment checks, and materializing a git tree without touching the
 * source worktree.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Sandbox {
  dir: string;
  cleanup(): Promise<void>;
}

const DEFAULT_PREFIX = 'dirgha-eval-';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

export async function createSandbox(opts: { parent?: string; prefix?: string } = {}): Promise<Sandbox> {
  const parent = resolve(opts.parent ?? tmpdir());
  const dir = await mkdtemp(join(parent, opts.prefix ?? DEFAULT_PREFIX));
  let cleaned = false;
  return {
    dir,
    async cleanup(): Promise<void> {
      if (cleaned) return;
      await rm(dir, { recursive: true, force: true });
      cleaned = true;
    },
  };
}

export function assertInside(root: string, target: string): string {
  const rootResolved = resolve(root);
  const targetResolved = resolve(rootResolved, target);
  const rel = relative(rootResolved, targetResolved);
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new Error(`path escapes sandbox root: ${targetResolved} is outside ${rootResolved}`);
  }
  return targetResolved;
}

export async function materializeGitArchive(sourceRepo: string, commit: string, dest: string): Promise<void> {
  const archive = await execFileBuffer('git', ['-C', sourceRepo, 'archive', '--format=tar', commit]);
  const tempDir = await mkdtemp(join(tmpdir(), 'dirgha-git-archive-'));
  const tarPath = join(tempDir, 'archive.tar');
  try {
    await writeFile(tarPath, archive);
    await mkdir(dest, { recursive: true });
    await execFileText('tar', ['-xf', tarPath, '-C', dest]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function execFileBuffer(file: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { encoding: 'buffer', maxBuffer: MAX_ARCHIVE_BYTES }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

function execFileText(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

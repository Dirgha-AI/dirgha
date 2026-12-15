/**
 * Sandboxed working directories for eval runs: throwaway temp dirs, path
 * containment checks, and materializing a git tree without touching the
 * source worktree.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { mkdir, mkdtemp, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Sandbox {
  dir: string;
  cleanup(): Promise<void>;
}

const DEFAULT_PREFIX = 'dirgha-eval-';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
// A full SHA-1 (40) or SHA-256 (64) object id. Anything else can be parsed by
// git as an option, so this is the primary defense for SEC-03.
const COMMIT_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

export async function createSandbox(opts: { parent?: string; prefix?: string } = {}): Promise<Sandbox> {
  const parent = resolve(opts.parent ?? tmpdir());
  const dir = await mkdtemp(join(parent, opts.prefix ?? DEFAULT_PREFIX));
  let cleaned = false;
  return {
    dir,
    async cleanup(): Promise<void> {
      if (cleaned) return;
      // Mark before deleting so repeated or concurrent calls are no-ops, and
      // never throw: cleanup runs from finally blocks and must not mask the
      // error that triggered it (SEC-17). A failed delete is best effort.
      cleaned = true;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export function assertInside(root: string, target: string): string {
  const rootResolved = resolve(root);
  const targetResolved = resolve(rootResolved, target);
  assertContained(rootResolved, targetResolved);
  // SEC-06: the lexical check above accepts a symlink inside the root that
  // points outside it. Compare canonical paths too, resolving the nearest
  // existing ancestor for paths that do not exist yet.
  assertContained(canonicalPath(rootResolved), canonicalPath(targetResolved));
  return targetResolved;
}

export async function materializeGitArchive(sourceRepo: string, commit: string, dest: string): Promise<void> {
  // SEC-03: git keeps parsing options after positional arguments, so a commit
  // such as `--output=/host/file` is an option, not a revision. Only a full
  // hex object id is accepted; `--end-of-options` is defense in depth.
  if (!COMMIT_OID.test(commit)) {
    throw new Error(`invalid commit: expected a full hex object id, got ${JSON.stringify(commit)}`);
  }
  const destResolved = resolve(dest);
  const archive = await gitArchive(sourceRepo, commit);
  const tempDir = await mkdtemp(join(tmpdir(), 'dirgha-git-archive-'));
  const tarPath = join(tempDir, 'archive.tar');
  try {
    await writeFile(tarPath, archive);
    // SEC-12: repo content is model-visible; keep it private even when `dest`
    // lives outside an already-0700 sandbox.
    await mkdir(destResolved, { recursive: true, mode: 0o700 });
    await execFileText('tar', ['-xf', tarPath, '-C', destResolved]);
    // SEC-08: tar extracts symlinks verbatim, including links to host paths.
    await removeEscapingSymlinks(destResolved);
  } finally {
    // SEC-17: best effort, and never mask the extraction error.
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** True when `target` is `root` itself or lives under it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertContained(root: string, target: string): void {
  if (!isInside(root, target)) {
    throw new Error(`path escapes sandbox root: ${target} is outside ${root}`);
  }
}

/**
 * Canonical absolute form of `p`, following symlinks even when the leaf does
 * not exist yet: the nearest existing ancestor is resolved with `realpath`
 * and the missing suffix is appended. Throws on symlink cycles.
 */
function canonicalPath(p: string, seen: Set<string> = new Set()): string {
  const current = resolve(p);
  if (seen.has(current)) {
    throw new Error(`symlink cycle while resolving path: ${current}`);
  }
  seen.add(current);

  const missing: string[] = [];
  let probe = current;
  for (;;) {
    let info: Stats | undefined;
    try {
      info = lstatSync(probe);
    } catch {
      info = undefined;
    }
    if (!info) {
      const parent = dirname(probe);
      if (parent === probe) return resolve(probe, ...missing);
      missing.unshift(basename(probe));
      probe = parent;
      continue;
    }
    if (info.isSymbolicLink()) {
      const link = readlinkSync(probe);
      const target = isAbsolute(link) ? link : resolve(dirname(probe), link);
      return resolve(canonicalPath(target, seen), ...missing);
    }
    return resolve(realpathSync(probe), ...missing);
  }
}

/**
 * SEC-08: walk the extracted tree, resolve every symlink, remove those whose
 * target lands outside `dest`, and report them so the caller fails safely
 * instead of using a tree that can write through to the host.
 */
async function removeEscapingSymlinks(dest: string): Promise<void> {
  const realDest = await realpath(dest);
  const escaping: string[] = [];
  const pending = [dest];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const link = await readlink(full);
        const target = canonicalPath(isAbsolute(link) ? link : resolve(dirname(full), link));
        if (!isInside(realDest, target)) escaping.push(full);
      } else if (entry.isDirectory()) {
        pending.push(full);
      }
    }
  }
  if (escaping.length === 0) return;
  await Promise.all(escaping.map(link => rm(link, { force: true })));
  throw new Error(
    `git archive contains symlinks escaping the destination: ${escaping.map(link => relative(dest, link)).join(', ')}`,
  );
}

let endOfOptionsSupport: Promise<boolean> | undefined;

/**
 * `--end-of-options` exists since git 2.24. Cache the probe: it only chooses
 * between two argument forms, both of which receive an already-validated oid.
 */
function supportsEndOfOptions(): Promise<boolean> {
  endOfOptionsSupport ??= execFileText('git', ['--version'])
    .then(output => {
      const match = /^git version (\d+)\.(\d+)/.exec(output);
      if (!match) return false;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      return major > 2 || (major === 2 && minor >= 24);
    })
    .catch(() => false);
  return endOfOptionsSupport;
}

async function gitArchive(sourceRepo: string, commit: string): Promise<Buffer> {
  const args = ['-C', sourceRepo, 'archive', '--format=tar'];
  if (await supportsEndOfOptions()) {
    return execFileBuffer('git', [...args, '--end-of-options', commit]);
  }
  // A `--` separator does not stop git from treating a rev as an option, so
  // validation above remains the real defense on old git versions.
  return execFileBuffer('git', [...args, '--', commit]);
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

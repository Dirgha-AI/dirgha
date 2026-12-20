/**
 * Read-only diff collection.
 *
 * Every git invocation is argv-based (no shell), passes
 * `--no-optional-locks` and sets `GIT_OPTIONAL_LOCKS=0` so git never
 * refreshes/writes `.git/index`, and only read-only git subcommands are
 * used (`rev-parse`, `symbolic-ref`, `merge-base`, `diff`, `ls-files`).
 * No files are created, modified or deleted by this module.
 */

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { safeEnvironment } from '../utils/env.js';
import { parseUnifiedDiff } from './parse.js';
import type { DiffFile, DiffHunk, DiffLine, DiffSnapshot } from './types.js';

export const MAX_PATCH_LINES = 5_000;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const MAX_UNTRACKED_LINES = 1_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
];

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function gitEnv(): Record<string, string> {
  return {
    ...safeEnvironment(),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    LC_ALL: 'C',
  };
}

function runGit(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        '--no-pager',
        ...args,
      ],
      {
        cwd,
        env: gitEnv(),
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr:
              (typeof stderr === 'string' && stderr.trim()) ||
              error.message,
          });
          return;
        }
        resolve({
          ok: true,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
  });
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const res = await runGit(['rev-parse', '--is-inside-work-tree'], cwd);
  return res.ok && res.stdout.trim() === 'true';
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const res = await runGit(
    ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
    cwd,
  );
  return res.ok && res.stdout.trim().length > 0;
}

async function detectBaseRef(cwd: string): Promise<string | undefined> {
  const symbolic = await runGit(
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    cwd,
  );
  if (symbolic.ok) {
    const ref = symbolic.stdout.trim();
    if (ref && (await refExists(cwd, ref))) return ref;
  }
  for (const candidate of ['main', 'master', 'origin/main', 'origin/master']) {
    if (await refExists(cwd, candidate)) return candidate;
  }
  return undefined;
}

function parsePatchIntoSnapshot(
  patch: string,
  scope: DiffSnapshot['scope'],
  extra: Partial<DiffSnapshot> = {},
): DiffSnapshot {
  const parsed = parseUnifiedDiff(patch, { maxLines: MAX_PATCH_LINES });
  const files = [...parsed.files].sort((a, b) => a.path.localeCompare(b.path));
  return {
    scope,
    ...extra,
    files,
    truncated: parsed.truncated || undefined,
    omittedLines: parsed.omittedLines || undefined,
  };
}

function buildUntrackedFile(
  relPath: string,
  content: Buffer,
): DiffFile {
  if (content.subarray(0, 8_000).includes(0)) {
    return {
      path: relPath,
      status: 'added',
      additions: 0,
      deletions: 0,
      hunks: [],
      binary: true,
      note: 'untracked binary file — diff not shown',
    };
  }
  let text = content.toString('utf8').replace(/\r\n/g, '\n');
  let truncated = false;
  let rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  if (rawLines.length > MAX_UNTRACKED_LINES) {
    rawLines = rawLines.slice(0, MAX_UNTRACKED_LINES);
    truncated = true;
  }
  const lines: DiffLine[] = rawLines.map((line, idx) => ({
    kind: 'add',
    text: line,
    newNo: idx + 1,
  }));
  const hunk: DiffHunk = {
    header: `@@ -0,0 +1,${lines.length} @@`,
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: lines.length,
    lines,
  };
  return {
    path: relPath,
    status: 'added',
    additions: lines.length,
    deletions: 0,
    hunks: [hunk],
    truncated: truncated || undefined,
    note: truncated
      ? `untracked file truncated at ${MAX_UNTRACKED_LINES} lines`
      : undefined,
  };
}

async function collectUntracked(cwd: string): Promise<DiffFile[]> {
  const res = await runGit(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    cwd,
  );
  if (!res.ok) return [];
  const paths = res.stdout
    .split('\0')
    .filter((p) => p.length > 0)
    .sort((a, b) => a.localeCompare(b));
  const out: DiffFile[] = [];
  for (const rel of paths) {
    const abs = join(cwd, rel);
    try {
      const info = await stat(abs);
      if (!info.isFile()) continue;
      if (info.size > MAX_UNTRACKED_BYTES) {
        out.push({
          path: rel,
          status: 'added',
          additions: 0,
          deletions: 0,
          hunks: [],
          truncated: true,
          note: `untracked file too large to preview (${info.size} bytes)`,
        });
        continue;
      }
      const buf = await readFile(abs);
      out.push(buildUntrackedFile(rel, buf));
    } catch {
      // File vanished or unreadable — skip honestly.
    }
  }
  return out;
}

/**
 * Working tree scope: staged + unstaged tracked changes vs HEAD, plus
 * untracked files as new-file diffs. Read-only.
 */
export async function collectWorkingDiff(cwd: string): Promise<DiffSnapshot> {
  if (!(await isGitRepo(cwd))) {
    return { scope: 'working', files: [], notRepo: true };
  }
  const head = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd);
  const args = head.ok
    ? ['diff', ...DIFF_FLAGS, 'HEAD', '--']
    : ['diff', '--cached', ...DIFF_FLAGS, '--'];
  const patch = await runGit(args, cwd);
  if (!patch.ok) {
    return {
      scope: 'working',
      files: [],
      error: `Could not read working diff: ${patch.stderr.trim() || 'git failed'}`,
    };
  }
  const snapshot = parsePatchIntoSnapshot(patch.stdout, 'working');
  const untracked = await collectUntracked(cwd);
  if (untracked.length > 0) {
    const merged = new Map<string, DiffFile>();
    for (const file of snapshot.files) merged.set(file.path, file);
    for (const file of untracked) {
      if (!merged.has(file.path)) merged.set(file.path, file);
    }
    snapshot.files = [...merged.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }
  if (snapshot.files.length === 0) {
    snapshot.emptyReason = 'No changes in the working tree.';
  }
  return snapshot;
}

/**
 * Branch scope: committed changes on HEAD since the merge-base with the
 * base branch (default auto-detected main/master/origin HEAD, or an
 * explicit `--base`). Read-only.
 */
export async function collectBranchDiff(
  cwd: string,
  explicitBase?: string,
): Promise<DiffSnapshot> {
  if (!(await isGitRepo(cwd))) {
    return { scope: 'branch', files: [], notRepo: true };
  }
  const base = explicitBase?.trim() || (await detectBaseRef(cwd));
  if (!base) {
    return {
      scope: 'branch',
      files: [],
      error:
        'No base branch found (tried main, master, origin/HEAD). Pass --base <ref>.',
    };
  }
  if (!(await refExists(cwd, base))) {
    return {
      scope: 'branch',
      base,
      files: [],
      error: `Base ref "${base}" not found. Pass --base <ref>.`,
    };
  }
  const mergeBase = await runGit(['merge-base', base, 'HEAD'], cwd);
  if (!mergeBase.ok || mergeBase.stdout.trim().length === 0) {
    return {
      scope: 'branch',
      base,
      files: [],
      error: `Could not find a merge base between ${base} and HEAD.`,
    };
  }
  const baseCommit = mergeBase.stdout.trim();
  const patch = await runGit(
    ['diff', ...DIFF_FLAGS, baseCommit, 'HEAD', '--'],
    cwd,
  );
  if (!patch.ok) {
    return {
      scope: 'branch',
      base,
      files: [],
      error: `Could not read branch diff: ${patch.stderr.trim() || 'git failed'}`,
    };
  }
  const snapshot = parsePatchIntoSnapshot(patch.stdout, 'branch', { base });
  if (snapshot.files.length === 0) {
    snapshot.emptyReason = `No changes against ${base}.`;
  }
  return snapshot;
}

/** Current branch name (read-only, best-effort). */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  const res = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (!res.ok) return undefined;
  const branch = res.stdout.trim();
  return branch || undefined;
}

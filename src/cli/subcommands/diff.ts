/**
 * `dirgha diff` — print the git diff (mirrors Antigravity's `/diff`,
 * non-interactive slice):
 *
 *   dirgha diff                 unified diff of unstaged working-tree changes
 *   dirgha diff --staged        unified diff of staged changes (`--cached` too)
 *   dirgha diff --stat          `git diff --stat` passthrough summary
 *   dirgha diff --json          {files, totalAdditions, totalDeletions, staged}
 *
 * Read-only: shells out to `git diff` via execFile (array form, no shell)
 * in `ctx.cwd` with `--no-color --no-ext-diff` so piped output stays
 * parseable regardless of user gitconfig. `--json` wins over `--stat`
 * when both are given.
 *
 * No-changes convention (same as cost/audit/keys/undo): human modes
 * print a muted `(no changes)` line on stdout and exit 0; `--json`
 * prints a parseable object with empty `files[]` and zero totals.
 * Untracked files are excluded in v1 (plain `git diff` semantics).
 * Not a git repo / git missing: one clean stderr line, exit 1, no
 * stack trace.
 */

import { execFile } from 'node:child_process';
import { stdout, stderr } from 'node:process';
import { promisify } from 'node:util';
import { style, defaultTheme } from '../../tui/theme.js';
import type { Subcommand } from './index.js';

const execFileAsync = promisify(execFile);

const USAGE = [
  'usage: dirgha diff [--staged|--cached] [--stat|--json]',
  '  (default)     Unified git diff of the working tree (unstaged changes)',
  '  --staged, --cached  Show staged changes instead',
  '  --stat        Summary (git diff --stat): files changed, insertions, deletions',
  '  --json        Machine-readable: {files:[{path,additions,deletions}],totalAdditions,totalDeletions,staged}',
  '  -h, --help    Show this help',
  '  Untracked files are excluded in v1 (plain git diff semantics).',
  '  No changes: human modes print "(no changes)"; --json prints empty files[].',
].join('\n');

interface DiffFile {
  path: string;
  additions: number;
  deletions: number;
}

function parseCount(raw: string): number {
  // Binary files report "-" for both counts in --numstat; treat as 0.
  if (raw === '-') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? 0 : n;
}

/** Parse `git diff --numstat` output: `<add>\t<del>\t<path>` per line. */
function parseNumstat(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    const firstTab = line.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = line.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;
    files.push({
      additions: parseCount(line.slice(0, firstTab)),
      deletions: parseCount(line.slice(firstTab + 1, secondTab)),
      // Renames arrive as `old => new`; kept as-is in v1.
      path: line.slice(secondTab + 1),
    });
  }
  return files;
}

async function gitDiff(args: string[], cwd: string): Promise<string> {
  const result = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return String(result.stdout);
}

function firstLine(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0);
  return line ?? '';
}

function describeGitError(err: unknown, cwd: string): string {
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown };
  if (e.code === 'ENOENT') {
    return 'git not found on PATH — install git to use `dirgha diff`';
  }
  const gitStderr = typeof e.stderr === 'string' ? e.stderr : '';
  if (gitStderr.toLowerCase().includes('not a git repository')) {
    return `not a git repository: ${cwd}`;
  }
  if (gitStderr.trim()) {
    return `git diff failed: ${firstLine(gitStderr)}`;
  }
  const message = typeof e.message === 'string' ? firstLine(e.message) : '';
  return `git diff failed: ${message || 'unknown error'}`;
}

export const diffSubcommand: Subcommand = {
  name: 'diff',
  description: 'Show working-tree or staged git diff (unified, --stat, or --json)',
  async run(argv, ctx): Promise<number> {
    // Help first (T-333 pattern): zero side effects — no git invocation,
    // no file reads, before anything that could prompt or mutate.
    if (argv.includes('--help') || argv.includes('-h')) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const staged = argv.includes('--staged') || argv.includes('--cached');
    const json = argv.includes('--json');
    const stat = argv.includes('--stat');
    const base = [
      'diff',
      '--no-color',
      '--no-ext-diff',
      ...(staged ? ['--cached'] : []),
    ];
    try {
      if (json) {
        const out = await gitDiff([...base, '--numstat'], ctx.cwd);
        const files = parseNumstat(out);
        const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
        const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
        stdout.write(`${JSON.stringify({ files, totalAdditions, totalDeletions, staged })}\n`);
        return 0;
      }
      const out = await gitDiff(stat ? [...base, '--stat'] : base, ctx.cwd);
      if (!out.trim()) {
        stdout.write(`${style(defaultTheme.muted, '(no changes)')}\n`);
        return 0;
      }
      stdout.write(out.endsWith('\n') ? out : `${out}\n`);
      return 0;
    } catch (err) {
      stderr.write(`${style(defaultTheme.danger, `dirgha diff: ${describeGitError(err, ctx.cwd)}`)}\n`);
      return 1;
    }
  },
};

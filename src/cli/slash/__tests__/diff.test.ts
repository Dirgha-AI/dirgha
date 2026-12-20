import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { diffCommand, parseDiffArgs, runDiffCommand } from '../diff.js';
import { builtinSlashCommands } from '../index.js';
import { SlashRegistry } from '../../slash.js';

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Diff Test', '-c', 'user.email=diff@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dirgha-diff-'));
  git(dir, ['init', '-b', 'main']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# Demo\nold tagline\n');
  writeFileSync(
    join(dir, 'src', 'app.ts'),
    'export function main() {\n  return "hello";\n}\n',
  );
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial']);
  git(dir, ['checkout', '-b', 'feature']);
  writeFileSync(
    join(dir, 'src', 'app.ts'),
    'export function main() {\n  return "hello, branch";\n}\n',
  );
  git(dir, ['add', 'src/app.ts']);
  git(dir, ['commit', '-m', 'branch change']);
  // Unstaged working tree change + untracked file.
  writeFileSync(join(dir, 'README.md'), '# Demo\nnew tagline\n');
  writeFileSync(join(dir, 'notes.txt'), 'untracked line\n');
  return dir;
}

interface TreeEntry {
  mtimeMs: number;
  sha256: string;
}

function snapshotTree(root: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const info = statSync(abs);
      if (info.isDirectory()) {
        walk(abs);
      } else {
        const rel = relative(root, abs);
        out[rel] = {
          mtimeMs: info.mtimeMs,
          sha256: createHash('sha256').update(readFileSync(abs)).digest('hex'),
        };
      }
    }
  };
  walk(root);
  return out;
}

describe('/diff command scopes', () => {
  let repo: string;

  beforeEach(() => {
    repo = makeRepo();
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('working scope shows unstaged tracked changes and untracked files', async () => {
    const out = await runDiffCommand(['working'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(out).toContain('Diff · working · unified');
    expect(out).toContain('README.md');
    expect(out).toContain('notes.txt');
    expect(out).toContain('- old tagline');
    expect(out).toContain('+ new tagline');
    expect(out).toContain('+ untracked line');
    expect(out).not.toContain('src/app.ts');
  });

  it('branch scope shows committed changes against auto-detected base', async () => {
    const out = await runDiffCommand(['branch'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(out).toContain('Diff · branch · base main · unified');
    expect(out).toContain('src/app.ts');
    expect(out).toContain('-   return "hello";');
    expect(out).toContain('+   return "hello, branch";');
    expect(out).not.toContain('notes.txt');
  });

  it('branch scope supports explicit --base and rejects unknown refs', async () => {
    const ok = await runDiffCommand(['branch', '--base', 'main'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(ok).toContain('base main');

    const missing = await runDiffCommand(['branch', '--base', 'does-not-exist'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(missing).toContain('Error: Base ref "does-not-exist" not found.');
  });

  it('last-turn is honestly empty without recorded edits, and renders recorded diffs', async () => {
    const empty = await runDiffCommand(['last-turn'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(empty).toContain('Diff · last turn · unified');
    expect(empty).toContain('No last-turn diff available');

    const patch = [
      '--- src/edited.ts',
      '+++ src/edited.ts',
      '@@ -1,1 +1,1 @@',
      '-const x = 1;',
      '+const x = 2;',
    ].join('\n');
    const rendered = await runDiffCommand(['last-turn'], {
      cwd: repo,
      width: 80,
      height: 24,
      getLastTurnDiff: () => patch,
    });
    expect(rendered).toContain('src/edited.ts');
    expect(rendered).toContain('- const x = 1;');
    expect(rendered).toContain('+ const x = 2;');
  });

  it('width selects split at 120 and unified at 80; explicit layout overrides', async () => {
    const wide = await runDiffCommand(['working'], {
      cwd: repo,
      width: 120,
      height: 40,
    });
    expect(wide).toContain('Diff · working · split');
    expect(wide).toContain(' │ ');

    const narrow = await runDiffCommand(['working', 'split'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(narrow).toContain('Diff · working · unified');
    expect(narrow).toContain('split needs 100 cols');
    expect(narrow).not.toContain(' │ ');

    const forcedUnified = await runDiffCommand(['working', 'unified'], {
      cwd: repo,
      width: 120,
      height: 40,
    });
    expect(forcedUnified).toContain('Diff · working · unified');
    expect(forcedUnified).not.toContain(' │ ');
  });

  it('read-only: never writes files, never mutates git state', async () => {
    const statusBefore = git(repo, ['status', '--porcelain']);
    const headBefore = git(repo, ['rev-parse', 'HEAD']).trim();
    const before = snapshotTree(repo);

    await runDiffCommand(['working'], { cwd: repo, width: 80, height: 24 });
    await runDiffCommand(['branch'], { cwd: repo, width: 120, height: 40 });
    await runDiffCommand(['last-turn'], {
      cwd: repo,
      width: 80,
      height: 24,
      getLastTurnDiff: () =>
        '--- README.md\n+++ README.md\n@@ -1,1 +1,1 @@\n-a\n+b',
    });
    await runDiffCommand(['branch', '--base', 'main'], {
      cwd: repo,
      width: 80,
      height: 24,
    });

    const after = snapshotTree(repo);
    expect(after).toEqual(before);
    expect(git(repo, ['status', '--porcelain'])).toBe(statusBefore);
    expect(git(repo, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
  });

  it('handles a clean working tree and a branch with no changes vs base', async () => {
    const clean = mkdtempSync(join(tmpdir(), 'dirgha-diff-clean-'));
    try {
      git(clean, ['init', '-b', 'main']);
      writeFileSync(join(clean, 'a.txt'), 'hello\n');
      git(clean, ['add', '.']);
      git(clean, ['commit', '-m', 'init']);
      const out = await runDiffCommand(['working'], {
        cwd: clean,
        width: 80,
        height: 24,
      });
      expect(out).toContain('No changes in the working tree.');

      const branchOut = await runDiffCommand(['branch'], {
        cwd: clean,
        width: 80,
        height: 24,
      });
      expect(branchOut).toContain('No changes against main.');
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  });

  it('reports not-a-repository outside a git work tree', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'dirgha-diff-plain-'));
    try {
      const out = await runDiffCommand(['working'], {
        cwd: plain,
        width: 80,
        height: 24,
      });
      expect(out).toContain('Not a git repository.');
      expect(out).toContain('Run /diff inside a git work tree.');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('truncates large diffs to the requested viewport height', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join(
      '\n',
    );
    writeFileSync(join(repo, 'huge.txt'), `${lines}\n`);
    const out = await runDiffCommand(['working'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    const outLines = out.split('\n');
    expect(outLines.length).toBeLessThanOrEqual(24);
    expect(out).toContain('more lines truncated');
    for (const line of outLines) expect(line.length).toBeLessThanOrEqual(80);
  });

  it('registry dispatches /diff and reports usage errors for bad args', async () => {
    expect(builtinSlashCommands.some((c) => c.name === 'diff')).toBe(true);
    const registry = new SlashRegistry();
    registry.register(diffCommand.name, diffCommand.execute);
    const ctx = {
      getCwd: () => repo,
      getLastTurnDiff: () => null,
    } as never;
    const result = await registry.dispatch('/diff working', ctx);
    expect(result.handled).toBe(true);
    expect(result.output).toContain('Diff · working · unified');

    const bad = await runDiffCommand(['nonsense'], {
      cwd: repo,
      width: 80,
      height: 24,
    });
    expect(bad).toContain('Unexpected argument "nonsense"');
    expect(bad).toContain('Usage: /diff');
  });
});

describe('parseDiffArgs', () => {
  it('parses scopes, layouts, base, wrap and dimensions', () => {
    const parsed = parseDiffArgs([
      'branch',
      'split',
      '--base',
      'main',
      '--no-wrap',
      '--width',
      '120',
      '--height=40',
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        scope: 'branch',
        layout: 'split',
        base: 'main',
        wordWrap: false,
        width: 120,
        height: 40,
      },
    });
  });

  it('defaults to working/auto/wrap and accepts scope aliases', () => {
    expect(parseDiffArgs([])).toEqual({
      ok: true,
      value: {
        scope: 'working',
        layout: 'auto',
        base: undefined,
        wordWrap: true,
        width: undefined,
        height: undefined,
      },
    });
    const last = parseDiffArgs(['last']);
    expect(last.ok && last.value.scope).toBe('last-turn');
    const wt = parseDiffArgs(['--scope', 'wt', '--layout', 'unified']);
    expect(wt.ok && wt.value.scope).toBe('working');
    expect(wt.ok && wt.value.layout).toBe('unified');
  });

  it('rejects missing or invalid option values', () => {
    expect(parseDiffArgs(['--base']).ok).toBe(false);
    expect(parseDiffArgs(['--width', '0']).ok).toBe(false);
    expect(parseDiffArgs(['--height', 'abc']).ok).toBe(false);
    expect(parseDiffArgs(['--scope', 'nope']).ok).toBe(false);
    expect(parseDiffArgs(['--bogus']).ok).toBe(false);
  });
});

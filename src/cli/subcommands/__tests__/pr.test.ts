import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execCommandRunner } from '../../../git/runner.js';
import { prSubcommand } from '../pr.js';

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join('');
    },
    get stderr() {
      return err.join('');
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const x = 1;',
  '+const x = 2;',
  ' export { x };',
  '',
].join('\n');

describe("dirgha pr CLI", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-cli-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('prints help and rejects unknown commands', async () => {
    const cap = captureOutput();
    try {
      expect(await prSubcommand.run(['--help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('stack status [--base');
      const code = await prSubcommand.run(['bogus'], { cwd: directory });
      expect(code).toBe(1);
      expect(cap.stderr).toContain("Unknown pr command 'bogus'");
    } finally {
      cap.restore();
    }
  });

  it('shows stack status oldest -> newest from a metadata file', async () => {
    const from = join(directory, 'prs.json');
    await writeFile(
      from,
      JSON.stringify([
        { branch: 'feat/two', base: 'feat/one', number: 2, state: 'open' },
        { branch: 'feat/one', base: 'main', number: 1, state: 'merged' },
      ]),
      'utf8',
    );
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['stack', 'status', `--from=${from}`, '--json'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.stdout) as {
        stacks: Array<{ nodes: Array<{ branch: string; state: string }> }>;
      };
      expect(parsed.stacks[0]!.nodes.map((node) => [node.branch, node.state])).toEqual([
        ['feat/one', 'merged'],
        ['feat/two', 'open'],
      ]);
    } finally {
      cap.restore();
    }
  });

  it('walks hunks and writes deterministic JSON + Markdown artifacts', async () => {
    const diffPath = join(directory, 'change.diff');
    const annotationsPath = join(directory, 'annotations.json');
    const outPath = join(directory, 'review.json');
    const mdPath = join(directory, 'review.md');
    await writeFile(diffPath, DIFF, 'utf8');
    await writeFile(
      annotationsPath,
      JSON.stringify([
        {
          file: 'src/a.ts',
          line: 1,
          category: 'correctness',
          severity: 'high',
          confidence: 0.8,
          message: 'Explain the constant change.',
        },
      ]),
      'utf8',
    );
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        [
          'review',
          '--step',
          `--diff=${diffPath}`,
          `--annotations=${annotationsPath}`,
          `--out=${outPath}`,
          `--md=${mdPath}`,
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      expect(cap.stdout).toContain('Step 1/1');
      expect(cap.stdout).toContain('@@ -1,2 +1,2 @@');
      const json = await readFile(outPath, 'utf8');
      const md = await readFile(mdPath, 'utf8');
      expect(JSON.parse(json).findings[0]).toMatchObject({
        file: 'src/a.ts',
        line: 1,
        category: 'correctness',
        severity: 'high',
      });
      expect(md).toContain('### F1 — high / correctness — `src/a.ts:1`');

      const second = await prSubcommand.run(
        [
          'review',
          `--diff=${diffPath}`,
          `--annotations=${annotationsPath}`,
          `--out=${outPath}`,
          `--md=${mdPath}`,
        ],
        { cwd: directory },
      );
      expect(second).toBe(0);
      expect(await readFile(outPath, 'utf8')).toBe(json);
      expect(await readFile(mdPath, 'utf8')).toBe(md);
    } finally {
      cap.restore();
    }
  });

  it('fails closed on malformed annotations', async () => {
    const diffPath = join(directory, 'change.diff');
    const annotationsPath = join(directory, 'annotations.json');
    await writeFile(diffPath, DIFF, 'utf8');
    await writeFile(
      annotationsPath,
      JSON.stringify([{ file: 'src/a.ts', line: 1, category: 'nope', severity: 'high', confidence: 1 }]),
      'utf8',
    );
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', `--diff=${diffPath}`, `--annotations=${annotationsPath}`, '--json'],
        { cwd: directory },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('invalid category');
    } finally {
      cap.restore();
    }
  });
});

describe("dirgha pr loop commands", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-loop-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function initBranch(): Promise<void> {
    const git = (args: string[]) => execCommandRunner('git', args, { cwd: directory });
    expect((await git(['init', '-q', '-b', 'main'])).exitCode).toBe(0);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test']);
    await writeFile(join(directory, 'a.txt'), 'one\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-q', '-m', 'init']);
    await git(['checkout', '-q', '-b', 'feat/loop']);
    await writeFile(join(directory, 'a.txt'), 'two\n', 'utf8');
    await git(['add', '.']);
    await git(['commit', '-q', '-m', 'feat: loop change']);
  }

  it('pr open plans a pull request in dry run and prints the gh command', async () => {
    await initBranch();
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['open', '--base=main'], { cwd: directory });
      expect(code).toBe(0);
      expect(cap.stdout).toContain("Dry run: would open a pull request for 'feat/loop' -> 'main'");
      expect(cap.stdout).toContain('Title: feat: loop');
      expect(cap.stdout).toContain('Command: gh pr create --base main --head feat/loop');
      expect(cap.stdout).toContain('Re-run with --apply to open it.');
    } finally {
      cap.restore();
    }
  });

  it('pr open --json returns the draft and the argv without calling the forge', async () => {
    await initBranch();
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['open', '--base=main', '--json'], { cwd: directory });
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.stdout);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.draft.head).toBe('feat/loop');
      expect(parsed.draft.base).toBe('main');
      expect(parsed.draft.title).toBe('feat: loop');
      expect(parsed.draft.command.slice(0, 3)).toEqual(['pr', 'create', '--base']);
    } finally {
      cap.restore();
    }
  });

  it('pr ship prints a dry-run plan for a real branch', async () => {
    await initBranch();
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['ship', '--base=main'], { cwd: directory });
      expect(code).toBe(0);
      expect(cap.stdout).toContain('Ship plan (dry run) for `feat/loop` -> `main`');
      expect(cap.stdout).toContain('[planned] push:');
      expect(cap.stdout).toContain('[planned] open:');
      expect(cap.stdout).toContain('[done] review: 1 file(s), 1 hunk(s), 0 finding(s)');
      expect(cap.stdout).toContain('[planned] post:');
      expect(cap.stdout).toContain('Nothing was pushed, opened or posted');
    } finally {
      cap.restore();
    }
  });

  it('pr ship --json returns the structured plan', async () => {
    await initBranch();
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['ship', '--base=main', '--json'], { cwd: directory });
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.stdout);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.branch).toBe('feat/loop');
      expect(parsed.steps.map((step: { id: string }) => step.id)).toEqual([
        'push',
        'open',
        'review',
        'post',
      ]);
      expect(parsed.pullRequest.created).toBe(false);
    } finally {
      cap.restore();
    }
  });

  it('pr autofix explains that it needs a review artifact or a base branch', async () => {
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['autofix'], { cwd: directory });
      expect(code).toBe(1);
      expect(cap.stderr).toContain('pr autofix needs --from <review.json> or --base <branch>');
    } finally {
      cap.restore();
    }
  });

  it('pr autofix rejects a malformed review artifact before calling a model', async () => {
    const bad = join(directory, 'bad.json');
    await writeFile(bad, JSON.stringify({ version: 1 }), 'utf8');
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(['autofix', `--from=${bad}`], { cwd: directory });
      expect(code).toBe(1);
      expect(cap.stderr).toContain('is not a review artifact');
    } finally {
      cap.restore();
    }
  });

  it('pr review --post --dry-run prints the comment command without calling the forge', async () => {
    const diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', `--diff=${diffPath}`, '--post', '--pr=5', '--dry-run'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      expect(cap.stdout).toContain('# Review: `main`...`worktree`');
      expect(cap.stderr).toContain('Dry run: would run gh pr comment 5 --body-file <body.md>');
    } finally {
      cap.restore();
    }
  });

  it('pr review --post --json includes the dry-run post result beside the artifact', async () => {
    const diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', `--diff=${diffPath}`, '--post', '--pr=9', '--dry-run', '--json'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.stdout);
      expect(parsed.artifact.version).toBe(1);
      expect(parsed.post).toMatchObject({ posted: false, dryRun: true, pr: 9 });
    } finally {
      cap.restore();
    }
  });

  it('pr review --post rejects a non-positive --pr', async () => {
    const diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', `--diff=${diffPath}`, '--post', '--pr=0'],
        { cwd: directory },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('--pr must be a positive integer');
    } finally {
      cap.restore();
    }
  });

  it('pr review --post --dry-run without --pr prints the placeholder command without calling gh', async () => {
    const diffPath = join(directory, 'change.diff');
    await writeFile(diffPath, DIFF, 'utf8');
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', `--diff=${diffPath}`, '--post', '--dry-run'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      expect(cap.stderr).toContain('Dry run: would run gh pr comment <pr> --body-file <body.md>');
    } finally {
      cap.restore();
    }
  });

  it('--dry-run wins over --apply in pr open and pr ship', async () => {
    await initBranch();
    const cap = captureOutput();
    try {
      const openCode = await prSubcommand.run(
        ['open', '--base=main', '--apply', '--dry-run'],
        { cwd: directory },
      );
      expect(openCode).toBe(0);
      expect(cap.stdout).toContain('Dry run: would open a pull request');
      const shipCode = await prSubcommand.run(
        ['ship', '--base=main', '--apply', '--dry-run'],
        { cwd: directory },
      );
      expect(shipCode).toBe(0);
      expect(cap.stdout).toContain('Ship plan (dry run)');
      expect(cap.stdout).toContain('Nothing was pushed, opened or posted');
    } finally {
      cap.restore();
    }
  });
});

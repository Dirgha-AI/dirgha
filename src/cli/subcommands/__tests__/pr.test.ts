import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

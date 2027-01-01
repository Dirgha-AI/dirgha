import { describe, expect, it } from 'vitest';
import type { CommandResult, CommandRunner } from '../../git/runner.js';
import { parseUnifiedDiff } from '../diff.js';
import {
  buildReviewArtifact,
  collectReviewDiff,
  renderReviewMarkdown,
  walkReviewDiff,
} from '../review.js';
import { ReviewAnnotationError, type FindingInput } from '../types.js';

const SAMPLE_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@ function a() {',
  ' const x = 1;',
  '-const y = 2;',
  '+const y = 3;',
  '+const z = 4;',
  ' return x + y;',
  '@@ -10,2 +11,2 @@ function b() {',
  ' keep();',
  '-old();',
  '+new();',
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+export const n = 1;',
  '+export const m = 2;',
  '',
].join('\n');

const FINDINGS: FindingInput[] = [
  {
    file: 'src/a.ts',
    line: 3,
    category: 'correctness',
    severity: 'high',
    confidence: 0.9,
    message: 'Check the changed constant.',
  },
  {
    file: 'src/new.ts',
    line: 2,
    category: 'tests',
    severity: 'low',
    confidence: 0.5,
    message: 'Add coverage for this export.',
  },
];

describe('unified diff parsing', () => {
  it('parses files, hunks and line numbers deterministically', () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    expect(files.map((file) => [file.path, file.status, file.hunks.length])).toEqual([
      ['src/a.ts', 'modified', 2],
      ['src/new.ts', 'added', 1],
    ]);
    const first = files[0]!.hunks[0]!;
    expect(first.header).toContain('@@ -1,3 +1,4 @@');
    expect(first.lines.map((line) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual([
      ['context', 1, 1, 'const x = 1;'],
      ['del', 2, null, 'const y = 2;'],
      ['add', null, 2, 'const y = 3;'],
      ['add', null, 3, 'const z = 4;'],
      ['context', 3, 4, 'return x + y;'],
    ]);
    expect(parseUnifiedDiff(SAMPLE_DIFF)).toEqual(files);
  });
});

describe('guided review walker', () => {
  it('visits every hunk in order with step numbers', async () => {
    const seen: Array<{ index: number; total: number; file: string; hunk: number }> = [];
    await walkReviewDiff(SAMPLE_DIFF, (step) => {
      seen.push({ index: step.index, total: step.total, file: step.file, hunk: step.hunk.index });
    });
    expect(seen).toEqual([
      { index: 1, total: 3, file: 'src/a.ts', hunk: 1 },
      { index: 2, total: 3, file: 'src/a.ts', hunk: 2 },
      { index: 3, total: 3, file: 'src/new.ts', hunk: 1 },
    ]);
  });
});

describe('review artifact', () => {
  it('is deterministic regardless of annotation order', () => {
    const a = buildReviewArtifact({
      diffText: SAMPLE_DIFF,
      base: 'main',
      head: 'feat/review',
      findings: FINDINGS,
    });
    const b = buildReviewArtifact({
      diffText: SAMPLE_DIFF,
      base: 'main',
      head: 'feat/review',
      findings: [...FINDINGS].reverse(),
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.findings.map((finding) => finding.id)).toEqual(['F1', 'F2']);
    expect(a.findings[0]).toMatchObject({
      file: 'src/a.ts',
      line: 3,
      category: 'correctness',
      severity: 'high',
      confidence: 0.9,
      hunk: 1,
    });
    expect(a.summary).toMatchObject({ files: 2, hunks: 3, findings: 2 });
    expect(a.summary.bySeverity.high).toBe(1);
    expect(a.summary.bySeverity.low).toBe(1);
    expect(a.diffSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.steps.map((step) => [step.index, step.file, step.hunk])).toEqual([
      [1, 'src/a.ts', 1],
      [2, 'src/a.ts', 2],
      [3, 'src/new.ts', 1],
    ]);
  });

  it('renders deterministic markdown', () => {
    const artifact = buildReviewArtifact({
      diffText: SAMPLE_DIFF,
      base: 'main',
      head: 'feat/review',
      findings: FINDINGS,
    });
    const md = renderReviewMarkdown(artifact);
    expect(md).toBe(renderReviewMarkdown(artifact));
    expect(md).toContain('# Review: `main`...`feat/review`');
    expect(md).toContain('### F1 — high / correctness — `src/a.ts:3`');
    expect(md).toContain('Confidence: 0.90 · hunk 1');
    expect(md).not.toContain('No findings recorded.');
    const empty = renderReviewMarkdown(
      buildReviewArtifact({ diffText: SAMPLE_DIFF, base: 'main', head: 'feat/review' }),
    );
    expect(empty).toContain('No findings recorded.');
  });

  it('rejects malformed annotations with explicit errors', () => {
    const base = { diffText: SAMPLE_DIFF, base: 'main', head: 'feat/review' };
    expect(() =>
      buildReviewArtifact({
        ...base,
        findings: [{ ...FINDINGS[0]!, category: 'nope' as never }],
      }),
    ).toThrow(ReviewAnnotationError);
    expect(() =>
      buildReviewArtifact({
        ...base,
        findings: [{ ...FINDINGS[0]!, severity: 'urgent' as never }],
      }),
    ).toThrow(ReviewAnnotationError);
    expect(() =>
      buildReviewArtifact({ ...base, findings: [{ ...FINDINGS[0]!, confidence: 1.5 }] }),
    ).toThrow(ReviewAnnotationError);
    expect(() =>
      buildReviewArtifact({ ...base, findings: [{ ...FINDINGS[0]!, file: 'src/missing.ts' }] }),
    ).toThrow(/not in the diff/);
    expect(() =>
      buildReviewArtifact({ ...base, findings: [{ ...FINDINGS[0]!, line: 0 }] }),
    ).toThrow(ReviewAnnotationError);
  });
});

describe('collectReviewDiff', () => {
  it('resolves both endpoints and uses their SHAs for the three-dot diff', async () => {
    const calls: string[][] = [];
    const headSha = 'a'.repeat(40);
    const baseSha = 'c'.repeat(40);
    const runner: CommandRunner = async (command, args): Promise<CommandResult> => {
      calls.push([command, ...args]);
      if (args[0] === 'branch') return { stdout: 'feat/x\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse') {
        return { stdout: `${args[3] === 'main^{commit}' ? baseSha : headSha}\n`, stderr: '', exitCode: 0 };
      }
      return { stdout: SAMPLE_DIFF, stderr: '', exitCode: 0 };
    };
    const result = await collectReviewDiff({
      gitRunner: runner,
      cwd: '/repo',
      base: 'main',
    });
    expect(result).toMatchObject({ base: 'main', head: 'feat/x', baseSha, headSha, diffText: SAMPLE_DIFF });
    expect(calls).toEqual([
      ['git', 'branch', '--show-current'],
      ['git', 'rev-parse', '--verify', '--end-of-options', 'feat/x^{commit}'],
      ['git', 'rev-parse', '--verify', '--end-of-options', 'main^{commit}'],
      ['git', 'diff', '--no-color', '--unified=3', '--end-of-options', `${baseSha}...${headSha}`],
    ]);
  });

  it('resolves an explicitly named head without reading the checked-out branch', async () => {
    const headSha = 'b'.repeat(40);
    const baseSha = 'd'.repeat(40);
    let diffRange = '';
    const runner: CommandRunner = async (_command, args): Promise<CommandResult> => {
      if (args[0] === 'branch') throw new Error('Unexpected branch lookup');
      if (args[0] === 'rev-parse') {
        const sha = args[3] === 'old-topic^{commit}' ? headSha : baseSha;
        return { stdout: `${sha}\n`, stderr: '', exitCode: 0 };
      }
      diffRange = args.at(-1)!;
      return { stdout: SAMPLE_DIFF, stderr: '', exitCode: 0 };
    };
    const result = await collectReviewDiff({ gitRunner: runner, cwd: '/repo', base: 'main', head: 'old-topic' });
    expect(result).toMatchObject({ baseSha, headSha });
    expect(diffRange).toBe(`${baseSha}...${headSha}`);
  });

  it('fails closed when either endpoint cannot be resolved to a full commit', async () => {
    for (const [ref, role] of [['topic', 'head'], ['main', 'base']] as const) {
      const runner: CommandRunner = async (_command, args): Promise<CommandResult> => ({
        stdout: args[3] === `${ref}^{commit}` ? 'not-a-commit\n' : `${'a'.repeat(40)}\n`,
        stderr: '',
        exitCode: 0,
      });
      await expect(collectReviewDiff({
        gitRunner: runner, cwd: '/repo', base: 'main', head: 'topic',
      })).rejects.toThrow(`Could not resolve review ${role} '${ref}' to a full commit SHA`);
    }
  });
});

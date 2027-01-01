import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrFixSubcommand } from '../pr-fix.js';
import { prSubcommand } from '../pr.js';
import type { CommandRunner } from '../../../git/runner.js';
import type { ReviewModelClient } from '../../../pr/review-adapter.js';
import type { ReviewArtifact } from '../../../pr/types.js';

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

const ARTIFACT: ReviewArtifact = {
  version: 1,
  base: 'main',
  head: 'feat/x',
  diffSha256: 'a'.repeat(64),
  files: [{ path: 'src/a.ts', hunks: 1, additions: 1, deletions: 1 }],
  steps: [],
  findings: [
    { id: 'f1', file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 0.9, message: 'off by one', side: 'new' },
  ],
  summary: {
    files: 1,
    hunks: 1,
    findings: 1,
    bySeverity: { info: 0, low: 0, medium: 0, high: 1, critical: 0 },
    byCategory: { correctness: 1, security: 0, performance: 0, style: 0, docs: 0, tests: 0, other: 0 },
  },
};

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  '-const x = 2;',
  '+const x = 1;',
  ' export { x };',
  '',
].join('\n');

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

describe('dirgha pr fix CLI', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-fix-'));
    await writeFile(join(directory, 'artifact.json'), JSON.stringify(ARTIFACT), 'utf8');
    await writeFile(
      join(directory, 'proposals.json'),
      JSON.stringify([{ findingId: 'f1', patch: PATCH, explanation: 'restore x' }]),
      'utf8',
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('prints help', async () => {
    const cap = captureOutput();
    try {
      const cmd = createPrFixSubcommand();
      expect(await cmd.run(['--help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('dirgha pr fix --artifact');
    } finally {
      cap.restore();
    }
  });

  it('dispatches through dirgha pr fix with flags intact', async () => {
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        [
          'fix',
          '--artifact',
          join(directory, 'artifact.json'),
          '--proposals',
          join(directory, 'proposals.json'),
          '--approve',
          'all',
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.stdout) as { dry_run: boolean; plan: Array<{ approved: boolean; patch_sha256: string | null }> };
      expect(parsed.dry_run).toBe(true);
      expect(parsed.plan).toHaveLength(1);
      expect(parsed.plan[0].approved).toBe(true);
      expect(parsed.plan[0].patch_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      cap.restore();
    }
  });

  it('dry-runs proposals without touching git', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createPrFixSubcommand({ runner });
    const cap = captureOutput();
    try {
      expect(
        await cmd.run(
          ['--artifact', join(directory, 'artifact.json'), '--proposals', join(directory, 'proposals.json'), '--approve', 'f1', '--json'],
          { cwd: directory },
        ),
      ).toBe(0);
      const result = JSON.parse(cap.stdout) as { dry_run: boolean; plan: Array<{ finding: string; approved: boolean; proposal: { patch: string } | null }> };
      expect(result.dry_run).toBe(true);
      expect(result.plan[0]).toMatchObject({ finding: 'f1', approved: true });
      expect(result.plan[0]!.proposal?.patch).toContain('const x = 1');
      expect(calls).toHaveLength(0);
    } finally {
      cap.restore();
    }
  });

  it('rejects proposals that are not approved and never calls git', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createPrFixSubcommand({ runner });
    const cap = captureOutput();
    try {
      expect(
        await cmd.run(
          ['--artifact', join(directory, 'artifact.json'), '--proposals', join(directory, 'proposals.json'), '--json'],
          { cwd: directory },
        ),
      ).toBe(0);
      const result = JSON.parse(cap.stdout) as { plan: Array<{ approved: boolean }> };
      expect(result.plan[0]!.approved).toBe(false);
      expect(calls).toHaveLength(0);
    } finally {
      cap.restore();
    }
  });

  it('applies an approved patch, re-reviews with the model, and reports the finding fixed', async () => {
    const calls: string[][] = [];
    const headSha = 'a'.repeat(40);
    const baseSha = 'c'.repeat(40);
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git' && args[0] === 'rev-parse') {
        const sha = args[3] === 'feat/x^{commit}' ? headSha : baseSha;
        return { exitCode: 0, stdout: `${sha}\n`, stderr: '' };
      }
      if (command === 'git' && args[0] === 'diff' && args[4] === `${baseSha}...${headSha}`) {
        return { exitCode: 0, stdout: DIFF, stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    let reviewCalls = 0;
    const client: ReviewModelClient = {
      complete: async () => {
        reviewCalls += 1;
        return '[]';
      },
    };
    const cmd = createPrFixSubcommand({ runner, client, model: 'fake-model' });
    const cap = captureOutput();
    try {
      const exitCode = await cmd.run(
          ['--artifact', join(directory, 'artifact.json'), '--proposals', join(directory, 'proposals.json'), '--approve', 'f1', '--apply', '--json'],
          { cwd: directory },
        );
      expect({ exitCode, stderr: cap.stderr }).toEqual({ exitCode: 0, stderr: '' });
      const result = JSON.parse(cap.stdout) as { dry_run: boolean; applied_count: number; re_reviews: number; outcomes: Array<{ finding_id: string; status: string }> };
      expect(result.dry_run).toBe(false);
      expect(result.applied_count).toBe(1);
      expect(result.re_reviews).toBe(1);
      expect(result.outcomes[0]).toMatchObject({ finding_id: 'f1', status: 'fixed' });
      expect(reviewCalls).toBe(1);
      expect(calls).toContainEqual(['git', 'rev-parse', '--verify', '--end-of-options', 'feat/x^{commit}']);
      expect(calls).toContainEqual(['git', 'rev-parse', '--verify', '--end-of-options', 'main^{commit}']);
      expect(calls).toContainEqual(['git', 'diff', '--no-color', '--unified=3', '--end-of-options', `${baseSha}...${headSha}`]);
      expect(calls.some((call) => call[0] === 'git' && call[1] === 'apply' && call[2] === '--check')).toBe(true);
      expect(calls.some((call) => call[0] === 'git' && call[1] === 'apply' && call[2] !== '--check')).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('fails closed when --apply has no model client for re-review', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: '', stderr: '' });
    const cmd = createPrFixSubcommand({ runner });
    const cap = captureOutput();
    try {
      expect(
        await cmd.run(
          ['--artifact', join(directory, 'artifact.json'), '--proposals', join(directory, 'proposals.json'), '--approve', 'all', '--apply'],
          { cwd: directory },
        ),
      ).toBe(1);
      expect(cap.stderr).toContain('requires a model client for the re-review');
    } finally {
      cap.restore();
    }
  });

  it('asks the model for a patch with --proposer model in dry-run', async () => {
    const client: ReviewModelClient = {
      complete: async () => `Here is the fix:\n\`\`\`diff\n${PATCH}\`\`\``,
    };
    const cmd = createPrFixSubcommand({ client, model: 'fake-model' });
    const cap = captureOutput();
    try {
      expect(
        await cmd.run(['--artifact', join(directory, 'artifact.json'), '--proposer', 'model', '--approve', 'all', '--json'], { cwd: directory }),
      ).toBe(0);
      const result = JSON.parse(cap.stdout) as { plan: Array<{ proposal: { patch: string } | null; approved: boolean }> };
      expect(result.plan[0]!.approved).toBe(true);
      expect(result.plan[0]!.proposal?.patch).toContain('const x = 1');
    } finally {
      cap.restore();
    }
  });
});

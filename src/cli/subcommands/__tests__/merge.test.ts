import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMergeSubcommand } from '../merge.js';
import type { CommandRunner } from '../../../git/runner.js';
import { reviewArtifactSha256, verifyPrMergeDecision } from '../../../pr/receipt.js';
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

const HEAD = 'b'.repeat(40);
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

const ARTIFACT: ReviewArtifact = {
  version: 1,
  base: 'main',
  head: 'feat/x',
  diffSha256: createHash('sha256').update(DIFF).digest('hex'),
  files: [{ path: 'src/a.ts', hunks: 1, additions: 1, deletions: 1 }],
  steps: [],
  findings: [],
  summary: {
    files: 1,
    hunks: 1,
    findings: 0,
    bySeverity: { info: 0, low: 0, medium: 0, high: 0, critical: 0 },
    byCategory: { correctness: 0, security: 0, performance: 0, style: 0, docs: 0, tests: 0, other: 0 },
  },
};

function prView(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    number: 500,
    title: 'Fix parser',
    author: { login: 'dirgha-agent' },
    baseRefName: 'main',
    headRefOid: HEAD,
    mergeable: 'MERGEABLE',
    isDraft: false,
    statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    reviews: [{ author: { login: 'salik' }, state: 'APPROVED', commit: { oid: HEAD } }],
    files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts' }],
    ...overrides,
  });
}

describe('dirgha merge CLI', () => {
  let directory: string;
  let privatePem: string;
  let publicPem: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-merge-cli-'));
    const pair = generateKeyPairSync('ed25519');
    privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await writeFile(join(directory, 'private.pem'), privatePem, 'utf8');
    await writeFile(join(directory, 'public.pem'), publicPem, 'utf8');
    await writeFile(join(directory, 'artifact.json'), JSON.stringify(ARTIFACT), 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('prints help', async () => {
    const cap = captureOutput();
    try {
      const cmd = createMergeSubcommand();
      expect(await cmd.run(['--help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('dirgha merge check --pr');
    } finally {
      cap.restore();
    }
  });

  it('evaluates a clean PR, signs a merge decision receipt, and verifies offline', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') return { exitCode: 0, stdout: prView(), stderr: '' };
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return { exitCode: 0, stdout: DIFF, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createMergeSubcommand({ runner });
    const cap = captureOutput();
    try {
      const code = await cmd.run(
        [
          'check',
          '--pr',
          '500',
          '--repo',
          'Dirgha-AI/dirgha',
          '--review',
          join(directory, 'artifact.json'),
          '--reviewer',
          'reviewer-1',
          '--model',
          'model-x',
          '--policy',
          'allow',
          '--key',
          join(directory, 'private.pem'),
          '--key-id',
          'key-1',
          '--out',
          join(directory, 'merge-receipt.json'),
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const output = JSON.parse(cap.stdout) as { verdict: string; merged: boolean; receipt: { kind: string } };
      expect(output.verdict).toBe('allow');
      expect(output.merged).toBe(false);
      expect(output.receipt.kind).toBe('pr.merge.decision');
      expect(calls.some((call) => call[0] === 'gh' && call[1] === 'pr' && call[2] === 'merge')).toBe(false);
    } finally {
      cap.restore();
    }
    const receipt = JSON.parse(await readFile(join(directory, 'merge-receipt.json'), 'utf8')) as {
      kind: string;
      payload: { head_sha: string; verdict: string; review_artifact_sha256?: string };
    };
    expect(receipt.payload.head_sha).toBe(HEAD);
    expect(receipt.payload.review_artifact_sha256).toBe(reviewArtifactSha256(ARTIFACT));
    const verified = verifyPrMergeDecision(receipt, { publicKey: publicPem, keyId: 'key-1' });
    expect(verified.ok).toBe(true);
  });

  it('refuses a PR with a pending check and never calls gh pr merge even with --apply', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: prView({ statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: null }] }),
          stderr: '',
        };
      }
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return { exitCode: 0, stdout: DIFF, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createMergeSubcommand({ runner });
    const cap = captureOutput();
    try {
      const code = await cmd.run(
        [
          'check',
          '--pr',
          '500',
          '--repo',
          'Dirgha-AI/dirgha',
          '--review',
          join(directory, 'artifact.json'),
          '--reviewer',
          'reviewer-1',
          '--apply',
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('Refusing to merge');
      expect(calls.some((call) => call[0] === 'gh' && call[1] === 'pr' && call[2] === 'merge')).toBe(false);
    } finally {
      cap.restore();
    }
  });

  it('merges with --match-head-commit only when the gate allows and --apply is passed', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') return { exitCode: 0, stdout: prView(), stderr: '' };
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return { exitCode: 0, stdout: DIFF, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cmd = createMergeSubcommand({ runner });
    const cap = captureOutput();
    try {
      const code = await cmd.run(
        [
          'check',
          '--pr',
          '500',
          '--repo',
          'Dirgha-AI/dirgha',
          '--review',
          join(directory, 'artifact.json'),
          '--reviewer',
          'reviewer-1',
          '--apply',
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const output = JSON.parse(cap.stdout) as { verdict: string; merged: boolean };
      expect(output.verdict).toBe('allow');
      expect(output.merged).toBe(true);
      const mergeCall = calls.find((call) => call[0] === 'gh' && call[1] === 'pr' && call[2] === 'merge');
      expect(mergeCall).toEqual([
        'gh',
        'pr',
        'merge',
        '500',
        '--repo',
        'Dirgha-AI/dirgha',
        '--squash',
        '--match-head-commit',
        HEAD,
      ]);
    } finally {
      cap.restore();
    }
  });
});

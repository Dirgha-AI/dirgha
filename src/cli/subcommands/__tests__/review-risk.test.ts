import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMergeSubcommand } from '../merge.js';
import { prSubcommand } from '../pr.js';
import type { CommandRunner } from '../../../git/runner.js';
import { verifyPrMergeDecision } from '../../../pr/receipt.js';
import type { ReviewArtifact } from '../../../pr/types.js';

function captureOutput(): { stdout: string; stderr: string; clear(): void; restore(): void } {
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
    clear: () => {
      out.length = 0;
      err.length = 0;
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

const SARIF = JSON.stringify({
  version: '2.1.0',
  runs: [
    {
      tool: { driver: { name: 'semgrep' } },
      results: [
        {
          ruleId: 'javascript.lang.security.audit.sqli',
          level: 'error',
          message: { text: 'SQL injection' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }],
        },
      ],
    },
  ],
});

const HEAD = 'e'.repeat(40);

describe('pr review --import/--triage and merge check --observe', () => {
  let directory: string;
  let privatePem: string;
  let publicPem: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-review-risk-'));
    const pair = await import('node:crypto').then(({ generateKeyPairSync }) => generateKeyPairSync('ed25519'));
    privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await writeFile(join(directory, 'private.pem'), privatePem, 'utf8');
    await writeFile(join(directory, 'public.pem'), publicPem, 'utf8');
    await writeFile(join(directory, 'a.patch'), DIFF, 'utf8');
    await writeFile(join(directory, 'findings.sarif'), SARIF, 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('imports a SARIF log, triages the finding and reports both in JSON', async () => {
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', '--diff', join(directory, 'a.patch'), '--import', join(directory, 'findings.sarif'), '--triage', 'F1=dismissed', '--json'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const out = JSON.parse(cap.stdout) as {
        artifact: ReviewArtifact;
        imported: { format: string; tool: string; findings: number; skipped: number };
      };
      expect(out.imported).toEqual({ format: 'sarif', tool: 'semgrep', findings: 1, skipped: 0 });
      expect(out.artifact.findings[0]).toMatchObject({ id: 'F1', source: 'sarif', tool: 'semgrep', triage: 'dismissed' });
      expect(out.artifact.summary.byTriage?.dismissed).toBe(1);
    } finally {
      cap.restore();
    }
  });

  it('rejects bare --import and --triage flags without values', async () => {
    const cap = captureOutput();
    try {
      expect(await prSubcommand.run(['review', '--diff', join(directory, 'a.patch'), '--import', '--json'], { cwd: directory })).toBe(1);
      expect(cap.stderr).toContain('--import requires a file value');
      cap.clear();
      expect(await prSubcommand.run(['review', '--diff', join(directory, 'a.patch'), '--triage'], { cwd: directory })).toBe(1);
      expect(cap.stderr).toContain('--triage requires a value');
    } finally {
      cap.restore();
    }
  });

  it('rejects an unknown finding id in --triage', async () => {
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', '--diff', join(directory, 'a.patch'), '--import', join(directory, 'findings.sarif'), '--triage', 'F9=dismissed', '--json'],
        { cwd: directory },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('Unknown finding');
    } finally {
      cap.restore();
    }
  });

  it('records risk and observe-mode auto-approval in the signed merge decision receipt', async () => {
    const artifact: ReviewArtifact = {
      version: 1,
      base: 'main',
      head: 'feat/a',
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
    await writeFile(join(directory, 'artifact.json'), JSON.stringify(artifact), 'utf8');
    const runner: CommandRunner = async (command, args) => {
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            number: 12,
            title: 'Small change',
            author: { login: 'dirgha-agent' },
            baseRefName: 'main',
            headRefOid: HEAD,
            mergeable: 'MERGEABLE',
            isDraft: false,
            statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
            reviews: [],
            files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts', additions: 1, deletions: 1 }],
            labels: [],
          }),
        };
      }
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return { exitCode: 0, stdout: DIFF, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cap = captureOutput();
    try {
      const cmd = createMergeSubcommand({ runner });
      const code = await cmd.run(
        [
          'check',
          '--pr', '12',
          '--repo', 'Dirgha-AI/dirgha',
          '--diff', join(directory, 'a.patch'),
          '--review', join(directory, 'artifact.json'),
          '--reviewer', 'reviewer-1',
          '--observe',
          '--key', join(directory, 'private.pem'),
          '--key-id', 'key-1',
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const out = JSON.parse(cap.stdout) as {
        verdict: string;
        risk: { tier: string; score: number };
        observe: { wouldAutoApprove: boolean; rules: Array<{ id: string; pass: boolean }> };
        receipt: { payload: { risk: { tier: string }; observe: { would_auto_approve: boolean; rules: unknown[] } } };
      };
      expect(out.verdict).toBe('allow');
      expect(out.risk.tier).toBe('low');
      expect(out.observe.wouldAutoApprove).toBe(true);
      expect(out.receipt.payload.risk.tier).toBe('low');
      expect(out.receipt.payload.observe.would_auto_approve).toBe(true);
      expect(out.receipt.payload.observe.rules).toHaveLength(4);
      const verified = verifyPrMergeDecision(out.receipt, { publicKey: publicPem, keyId: 'key-1' });
      expect(verified.ok).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('accepts --observe=true like --security=true and rejects other --observe values', async () => {
    const artifact: ReviewArtifact = {
      version: 1,
      base: 'main',
      head: 'feat/a',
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
    await writeFile(join(directory, 'artifact.json'), JSON.stringify(artifact), 'utf8');
    const runner: CommandRunner = async (command, args) => {
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            number: 13,
            title: 'Small change',
            author: { login: 'dirgha-agent' },
            baseRefName: 'main',
            headRefOid: HEAD,
            mergeable: 'MERGEABLE',
            isDraft: false,
            statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
            reviews: [],
            files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts', additions: 1, deletions: 1 }],
            labels: [],
          }),
        };
      }
      if (command === 'gh' && args[0] === 'pr' && args[1] === 'diff') return { exitCode: 0, stdout: DIFF, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const cap = captureOutput();
    try {
      const cmd = createMergeSubcommand({ runner });
      const code = await cmd.run(
        ['check', '--pr', '13', '--repo', 'Dirgha-AI/dirgha', '--diff', join(directory, 'a.patch'), '--review', join(directory, 'artifact.json'), '--reviewer', 'reviewer-1', '--observe=true', '--json'],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const out = JSON.parse(cap.stdout) as { observe?: { wouldAutoApprove: boolean } };
      expect(out.observe?.wouldAutoApprove).toBe(true);
      cap.clear();
      const bad = await cmd.run(
        ['check', '--pr', '13', '--repo', 'Dirgha-AI/dirgha', '--diff', join(directory, 'a.patch'), '--observe=false', '--json'],
        { cwd: directory },
      );
      expect(bad).toBe(1);
      expect(cap.stderr).toContain('--observe is a switch');
    } finally {
      cap.restore();
    }
  });

  it('refuses a bad --risk value', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: '{}', stderr: '' });
    const cap = captureOutput();
    try {
      const cmd = createMergeSubcommand({ runner });
      const code = await cmd.run(['check', '--pr', '12', '--risk', 'extreme', '--diff', join(directory, 'a.patch')], {
        cwd: directory,
      });
      expect(code).toBe(1);
      expect(cap.stderr).toContain('--risk must be one of auto');
    } finally {
      cap.restore();
    }
  });
});

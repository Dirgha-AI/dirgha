import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prSubcommand } from '../pr.js';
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
  head: 'feat/eng-123',
  diffSha256: 'a'.repeat(64),
  files: [],
  steps: [],
  findings: [
    { id: 'f1', file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 0.9, message: 'bug', side: 'new' },
  ],
  summary: {
    files: 0,
    hunks: 0,
    findings: 1,
    bySeverity: { info: 0, low: 0, medium: 0, high: 1, critical: 0 },
    byCategory: { correctness: 1, security: 0, performance: 0, style: 0, docs: 0, tests: 0, other: 0 },
  },
};

describe('dirgha pr receipt CLI', () => {
  let directory: string;
  let privatePem: string;
  let publicPem: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-receipt-cli-'));
    const pair = generateKeyPairSync('ed25519');
    privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await writeFile(join(directory, 'artifact.json'), JSON.stringify(ARTIFACT), 'utf8');
    await writeFile(join(directory, 'private.pem'), privatePem, 'utf8');
    await writeFile(join(directory, 'public.pem'), publicPem, 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('prints receipt help', async () => {
    const cap = captureOutput();
    try {
      expect(await prSubcommand.run(['receipt', 'help'], { cwd: directory })).toBe(0);
      expect(cap.stdout).toContain('dirgha pr receipt <command>');
    } finally {
      cap.restore();
    }
  });

  it('creates a dry-run payload, signs a receipt, and verifies it offline', async () => {
    const dryCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          ['receipt', 'create', '--artifact', join(directory, 'artifact.json'), '--repo', 'Dirgha-AI/dirgha', '--model', 'reviewer-1', '--json'],
          { cwd: directory },
        ),
      ).toBe(0);
      const dry = JSON.parse(dryCap.stdout) as { dry_run: boolean; payload: { schema: string; findings: { open_high: number } }; payload_sha256: string };
      expect(dry.dry_run).toBe(true);
      expect(dry.payload.schema).toBe('dirgha.pr.review-receipt/v1');
      expect(dry.payload.findings.open_high).toBe(1);
      expect(dry.payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      dryCap.restore();
    }

    const signCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          [
            'receipt',
            'create',
            '--artifact',
            join(directory, 'artifact.json'),
            '--repo',
            'Dirgha-AI/dirgha',
            '--work-item',
            'linear:ENG-123',
            '--model',
            'reviewer-1',
            '--key',
            join(directory, 'private.pem'),
            '--key-id',
            'key-1',
            '--out',
            join(directory, 'review-receipt.json'),
            '--json',
          ],
          { cwd: directory },
        ),
      ).toBe(0);
      const receipt = JSON.parse(signCap.stdout) as { kind: string; key_id: string; signature: string };
      expect(receipt.kind).toBe('pr.review');
      expect(receipt.key_id).toBe('key-1');
      expect(receipt.signature.length).toBeGreaterThan(10);
    } finally {
      signCap.restore();
    }

    const verifyCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          [
            'receipt',
            'verify',
            '--receipt',
            join(directory, 'review-receipt.json'),
            '--key',
            join(directory, 'public.pem'),
            '--key-id',
            'key-1',
            '--artifact',
            join(directory, 'artifact.json'),
            '--json',
          ],
          { cwd: directory },
        ),
      ).toBe(0);
      const verified = JSON.parse(verifyCap.stdout) as { ok: boolean; kind: string; state: string };
      expect(verified.ok).toBe(true);
      expect(verified.kind).toBe('pr.review');
      expect(verified.state).toBe('verified');
    } finally {
      verifyCap.restore();
    }
  });

  it('fails verification on a tampered receipt and on a wrong artifact', async () => {
    const signCap = captureOutput();
    try {
      await prSubcommand.run(
        [
          'receipt',
          'create',
          '--artifact',
          join(directory, 'artifact.json'),
          '--repo',
          'Dirgha-AI/dirgha',
          '--key',
          join(directory, 'private.pem'),
          '--key-id',
          'key-1',
          '--out',
          join(directory, 'review-receipt.json'),
        ],
        { cwd: directory },
      );
    } finally {
      signCap.restore();
    }
    const receipt = JSON.parse(await readFile(join(directory, 'review-receipt.json'), 'utf8')) as {
      payload: { repo: string };
    };
    receipt.payload.repo = 'evil/repo';
    await writeFile(join(directory, 'tampered.json'), JSON.stringify(receipt), 'utf8');
    const tamperedCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          ['receipt', 'verify', '--receipt', join(directory, 'tampered.json'), '--key', join(directory, 'public.pem'), '--json'],
          { cwd: directory },
        ),
      ).toBe(1);
      expect(JSON.parse(tamperedCap.stdout)).toMatchObject({ ok: false });
    } finally {
      tamperedCap.restore();
    }

    const wrongArtifact = { ...ARTIFACT, diffSha256: 'c'.repeat(64) };
    await writeFile(join(directory, 'wrong-artifact.json'), JSON.stringify(wrongArtifact), 'utf8');
    const wrongCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          [
            'receipt',
            'verify',
            '--receipt',
            join(directory, 'review-receipt.json'),
            '--key',
            join(directory, 'public.pem'),
            '--artifact',
            join(directory, 'wrong-artifact.json'),
            '--json',
          ],
          { cwd: directory },
        ),
      ).toBe(1);
      expect(JSON.parse(wrongCap.stdout)).toMatchObject({ ok: false, reason: 'artifact_digest_mismatch' });
    } finally {
      wrongCap.restore();
    }
  });

  it('builds and signs a dossier from review and merge receipts', async () => {
    const cap = captureOutput();
    try {
      await prSubcommand.run(
        [
          'receipt',
          'create',
          '--artifact',
          join(directory, 'artifact.json'),
          '--repo',
          'Dirgha-AI/dirgha',
          '--key',
          join(directory, 'private.pem'),
          '--key-id',
          'key-1',
          '--out',
          join(directory, 'review-receipt.json'),
        ],
        { cwd: directory },
      );
    } finally {
      cap.restore();
    }
    const reviewReceipt = JSON.parse(await readFile(join(directory, 'review-receipt.json'), 'utf8')) as {
      payload: { repo: string; pr?: number; head_sha?: string; verdict?: string };
    };
    const mergePayload = {
      schema: 'dirgha.pr.merge-decision/v1',
      repo: 'Dirgha-AI/dirgha',
      pr: 500,
      head_sha: 'b'.repeat(40),
      base: 'main',
      verdict: 'allow',
      gates: [{ id: 'checks', status: 'pass', detail: 'green' }],
      reasons: [],
      issued_at: '2026-12-27T13:05:00.000Z',
    };
    const { signReceipt } = await import('../../../receipts/receipt.js');
    const mergeReceipt = signReceipt(mergePayload, privatePem, { keyId: 'key-1', kind: 'pr.merge.decision', issuedAt: mergePayload.issued_at });
    await writeFile(join(directory, 'merge-receipt.json'), JSON.stringify(mergeReceipt), 'utf8');
    expect(reviewReceipt.payload.repo).toBe('Dirgha-AI/dirgha');

    const dossierCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          [
            'receipt',
            'dossier',
            '--review',
            join(directory, 'review-receipt.json'),
            '--merge',
            join(directory, 'merge-receipt.json'),
            '--key',
            join(directory, 'private.pem'),
            '--key-id',
            'key-1',
            '--out',
            join(directory, 'dossier.json'),
            '--json',
          ],
          { cwd: directory },
        ),
      ).toBe(0);
      const dossier = JSON.parse(dossierCap.stdout) as { kind: string; payload: { verdict: string; review_receipt_sha256: string } };
      expect(dossier.kind).toBe('pr.dossier');
      expect(dossier.payload.verdict).toBe('allow');
      expect(dossier.payload.review_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      dossierCap.restore();
    }

    const verifyCap = captureOutput();
    try {
      expect(
        await prSubcommand.run(
          ['receipt', 'verify', '--receipt', join(directory, 'dossier.json'), '--key', join(directory, 'public.pem'), '--json'],
          { cwd: directory },
        ),
      ).toBe(0);
      expect(JSON.parse(verifyCap.stdout)).toMatchObject({ ok: true, kind: 'pr.dossier' });
    } finally {
      verifyCap.restore();
    }
  });
});

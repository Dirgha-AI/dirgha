import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prSubcommand } from '../pr.js';
import { verifyPrReviewReceipt } from '../../../pr/receipt.js';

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

const FINDINGS = JSON.stringify([
  { file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 0.9, message: 'x changed', side: 'new' },
]);

describe('dirgha pr review --model', () => {
  let directory: string;
  let privatePem: string;
  let publicPem: string;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-review-model-'));
    const pair = generateKeyPairSync('ed25519');
    privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await writeFile(join(directory, 'change.diff'), DIFF, 'utf8');
    await writeFile(join(directory, 'private.pem'), privatePem, 'utf8');
    await writeFile(join(directory, 'public.pem'), publicPem, 'utf8');
    await mkdir(join(directory, '.dirgha/work'), { recursive: true });
    await writeFile(
      join(directory, '.dirgha/work/items.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            source: 'local',
            id: 'local:local-1',
            externalId: 'local-1',
            title: 'Fix parser',
            description: 'Body',
            status: 'planned',
            labels: [],
            acceptance: ['trailing commas parse'],
          },
        ],
      }),
      'utf8',
    );
    process.env.DIRGHA_REVIEW_BASE_URL = 'https://review.test/v1';
    process.env.DIRGHA_REVIEW_MODEL = 'model-x';
    process.env.DIRGHA_REVIEW_API_KEY = 'test-key';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
    await rm(directory, { recursive: true, force: true });
  });

  it('runs a model review, writes the artifact, and signs a pr.review receipt', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: FINDINGS } }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        [
          'review',
          '--diff',
          join(directory, 'change.diff'),
          '--base',
          'main',
          '--head',
          'feat/x',
          '--model',
          'model-x',
          '--work-item',
          'local:local-1',
          '--repo',
          'Dirgha-AI/dirgha',
          '--out',
          join(directory, 'review.json'),
          '--receipt-out',
          join(directory, 'review-receipt.json'),
          '--key',
          join(directory, 'private.pem'),
          '--key-id',
          'key-1',
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const artifact = JSON.parse(cap.stdout) as { findings: Array<{ file: string; severity: string }> };
      expect(artifact.findings).toHaveLength(1);
      expect(artifact.findings[0]).toMatchObject({ file: 'src/a.ts', severity: 'high' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://review.test/v1/chat/completions');
      const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
      expect(body.messages[1]!.content).toContain('Fix parser');
      expect(body.messages[1]!.content).toContain('trailing commas parse');
    } finally {
      cap.restore();
    }

    const receipt = JSON.parse(await readFile(join(directory, 'review-receipt.json'), 'utf8')) as {
      kind: string;
      payload: { work_item?: { id: string }; reviewer: { model: string }; findings: { open_high: number } };
    };
    expect(receipt.kind).toBe('pr.review');
    expect(receipt.payload.work_item?.id).toBe('local-1');
    expect(receipt.payload.reviewer.model).toBe('model-x');
    expect(receipt.payload.findings.open_high).toBe(1);
    const artifact = JSON.parse(await readFile(join(directory, 'review.json'), 'utf8')) as never;
    const verified = verifyPrReviewReceipt(receipt, { publicKey: publicPem, keyId: 'key-1', artifact });
    expect(verified.ok).toBe(true);
  });

  it('merges human annotations with model findings', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: FINDINGS } }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const annotationsPath = join(directory, 'annotations.json');
    await writeFile(
      annotationsPath,
      JSON.stringify([
        { file: 'src/a.ts', line: 2, category: 'style', severity: 'low', confidence: 0.8, message: 'human note', side: 'new' },
      ]),
      'utf8',
    );
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        [
          'review',
          '--diff',
          join(directory, 'change.diff'),
          '--base',
          'main',
          '--head',
          'feat/x',
          '--model',
          'model-x',
          '--annotations',
          annotationsPath,
          '--json',
        ],
        { cwd: directory },
      );
      expect(code).toBe(0);
      const artifact = JSON.parse(cap.stdout) as { findings: Array<{ message: string; severity: string }> };
      expect(artifact.findings).toHaveLength(2);
      expect(artifact.findings.map((finding) => finding.message)).toEqual(expect.arrayContaining(['x changed', 'human note']));
    } finally {
      cap.restore();
    }
  });

  it('fails closed when the model env is not configured', async () => {
    delete process.env.DIRGHA_REVIEW_BASE_URL;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.DIRGHA_REVIEW_MODEL;
    delete process.env.OPENAI_MODEL;
    delete process.env.DIRGHA_REVIEW_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const cap = captureOutput();
    try {
      const code = await prSubcommand.run(
        ['review', '--diff', join(directory, 'change.diff'), '--base', 'main', '--model', 'model-x'],
        { cwd: directory },
      );
      expect(code).toBe(1);
      expect(cap.stderr).toContain('--model requires DIRGHA_REVIEW_BASE_URL');
    } finally {
      cap.restore();
    }
  });
});

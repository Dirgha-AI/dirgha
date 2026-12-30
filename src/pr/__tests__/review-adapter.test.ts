import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ReviewAdapterError,
  buildReviewPrompt,
  createOpenAiCompatibleClient,
  loadReviewCriteria,
  parseReviewFindings,
  reviewClientFromEnv,
  runModelReview,
  type ReviewModelClient,
} from '../review-adapter.js';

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

const FINDINGS_JSON = JSON.stringify([
  { file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 0.9, message: 'x changed', side: 'new' },
]);

describe('review prompt and parsing', () => {
  it('builds a prompt with work item context, criteria and diff', () => {
    const prompt = buildReviewPrompt({
      diffText: DIFF,
      workItem: {
        id: 'ENG-123',
        title: 'Fix parser',
        description: 'Body text',
        acceptance: ['trailing commas parse'],
        labels: ['bug'],
      },
      criteria: 'Flag any change to auth.',
    });
    expect(prompt.system).toContain('JSON array of findings');
    expect(prompt.system).toContain('correctness');
    expect(prompt.user).toContain('ENG-123');
    expect(prompt.user).toContain('trailing commas parse');
    expect(prompt.user).toContain('Flag any change to auth.');
    expect(prompt.user).toContain('```diff');
  });

  it('parses plain, fenced and wrapped JSON findings', () => {
    expect(parseReviewFindings(FINDINGS_JSON, DIFF)).toHaveLength(1);
    expect(parseReviewFindings('```json\n' + FINDINGS_JSON + '\n```', DIFF)).toHaveLength(1);
    expect(parseReviewFindings(JSON.stringify({ findings: JSON.parse(FINDINGS_JSON) }), DIFF)).toHaveLength(1);
    expect(parseReviewFindings('[]', DIFF)).toEqual([]);
  });

  it('rejects a finding whose line is outside every diff hunk', () => {
    const outside = JSON.stringify([
      { file: 'src/a.ts', line: 999, category: 'correctness', severity: 'high', confidence: 0.9, message: 'hallucinated', side: 'new' },
    ]);
    expect(() => parseReviewFindings(outside, DIFF)).toThrow(/not inside any diff hunk/);
  });

  it('fails closed on invalid findings and non-JSON output', () => {
    expect(() => parseReviewFindings('not json at all', DIFF)).toThrow(ReviewAdapterError);
    expect(() =>
      parseReviewFindings(JSON.stringify([{ file: 'src/missing.ts', line: 1, category: 'correctness', severity: 'high', confidence: 0.9 }]), DIFF),
    ).toThrow('invalid finding');
    expect(() =>
      parseReviewFindings(JSON.stringify([{ file: 'src/a.ts', line: 2, category: 'nope', severity: 'high', confidence: 0.9 }]), DIFF),
    ).toThrow('invalid finding');
    expect(() =>
      parseReviewFindings(JSON.stringify([{ file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 2 }]), DIFF),
    ).toThrow('invalid finding');
  });
});

describe('model clients', () => {
  it('runs a model review end to end with an injected client', async () => {
    const client: ReviewModelClient = { complete: async () => FINDINGS_JSON };
    const result = await runModelReview({
      diffText: DIFF,
      base: 'main',
      head: 'feat/x',
      client,
      reviewer: 'reviewer-1',
      model: 'model-x',
      provider: 'provider-y',
    });
    expect(result.artifact.findings).toHaveLength(1);
    expect(result.artifact.findings[0]).toMatchObject({ file: 'src/a.ts', line: 2, severity: 'high' });
    expect(result.reviewer).toEqual({ kind: 'model', name: 'reviewer-1', model: 'model-x', provider: 'provider-y' });
  });

  it('speaks the OpenAI-compatible chat completions wire', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ choices: [{ message: { content: FINDINGS_JSON } }] }), { status: 200 });
    }) as typeof fetch;
    const client = createOpenAiCompatibleClient({
      baseUrl: 'https://example.test/v1/',
      apiKey: 'test-key',
      model: 'model-x',
      fetchImpl,
    });
    const text = await client.complete({ system: 'sys', user: 'usr' });
    expect(text).toBe(FINDINGS_JSON);
    expect(calls[0]!.url).toBe('https://example.test/v1/chat/completions');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
    const body = JSON.parse(String(calls[0]!.init.body)) as { model: string; messages: Array<{ role: string; content: string }> };
    expect(body.model).toBe('model-x');
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ]);
  });

  it('surfaces HTTP errors and unconfigured env', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 500 })) as typeof fetch;
    const client = createOpenAiCompatibleClient({ baseUrl: 'https://example.test/v1', model: 'm', fetchImpl });
    await expect(client.complete({ system: 's', user: 'u' })).rejects.toThrow('Review model HTTP 500');
    expect(reviewClientFromEnv({})).toBeNull();
    expect(reviewClientFromEnv({ DIRGHA_REVIEW_BASE_URL: 'http://localhost:11434/v1', DIRGHA_REVIEW_MODEL: 'qwen' })).toMatchObject({
      model: 'qwen',
      provider: 'openai-compatible',
    });
  });
});

describe('review criteria loading', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-review-criteria-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('reads REVIEW.md, falls back to .dirgha/review.md, and honours an explicit path', async () => {
    expect(await loadReviewCriteria(directory)).toBeUndefined();
    await writeFile(join(directory, 'REVIEW.md'), 'Root criteria\n', 'utf8');
    expect(await loadReviewCriteria(directory)).toBe('Root criteria\n');
    await writeFile(join(directory, 'custom.md'), 'Custom criteria\n', 'utf8');
    expect(await loadReviewCriteria(directory, join(directory, 'custom.md'))).toBe('Custom criteria\n');
    await expect(loadReviewCriteria(directory, join(directory, 'missing.md'))).rejects.toThrow('Could not read review criteria');
  });
});

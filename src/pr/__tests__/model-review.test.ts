import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '../diff.js';
import {
  buildModelReviewPrompt,
  parseModelFindings,
  runModelReview,
  type CompleteFn,
} from '../model-review.js';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const x = 1;',
  '-const y = 2;',
  '+const y = 3;',
  '+if (x === y) { throw new Error("boom"); }',
  ' export { x, y };',
  '',
].join('\n');

const FILES = parseUnifiedDiff(DIFF);

describe('buildModelReviewPrompt', () => {
  it('includes the diff, the JSON contract and the finding limit', () => {
    const built = buildModelReviewPrompt(DIFF, { maxFindings: 5 });
    expect(built.truncated).toBe(false);
    expect(built.system).toContain('JSON array only');
    expect(built.system).toContain('"category"');
    expect(built.prompt).toContain('```diff');
    expect(built.prompt).toContain('+const y = 3;');
    expect(built.prompt).toContain('Return at most 5 findings as a JSON array.');
  });

  it('truncates very large diffs and says so', () => {
    const big = `${DIFF}${'+const filler = 1;\n'.repeat(500)}`;
    const built = buildModelReviewPrompt(big, { maxDiffChars: 1_000 });
    expect(built.truncated).toBe(true);
    expect(built.prompt).toContain('[... diff truncated at 1000 characters ...]');
    expect(built.prompt).toContain('only report findings in the shown portion');
  });
});

describe('parseModelFindings', () => {
  it('accepts a bare JSON array and marks findings as model-sourced', () => {
    const reply = JSON.stringify([
      {
        file: 'src/a.ts',
        line: 3,
        category: 'correctness',
        severity: 'high',
        confidence: 0.9,
        message: 'y changed from 2 to 3 without updating the caller.',
      },
    ]);
    const result = parseModelFindings(reply, FILES);
    expect(result.dropped).toEqual([]);
    expect(result.findings).toEqual([
      {
        file: 'src/a.ts',
        line: 3,
        category: 'correctness',
        severity: 'high',
        confidence: 0.9,
        message: 'y changed from 2 to 3 without updating the caller.',
        side: 'new',
        source: 'model',
      },
    ]);
  });

  it('skips earlier fenced blocks and uses the first one that parses', () => {
    const reply = [
      'The code indexes into arr[0] and arr[1] — see the diff:',
      '```diff',
      '+if (arr[0] === arr[1]) { throw new Error("boom"); }',
      '```',
      'Findings:',
      '```json',
      JSON.stringify([
        { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', confidence: 0.9, message: 'm' },
      ]),
      '```',
    ].join('\n');
    const result = parseModelFindings(reply, FILES);
    expect(result.dropped).toEqual([]);
    expect(result.findings).toHaveLength(1);
  });

  it('drops a finding whose line is not in the diff and an invalid side', () => {
    const reply = JSON.stringify([
      { file: 'src/a.ts', line: 99999, category: 'correctness', severity: 'high', confidence: 0.9, message: 'hallucinated' },
      { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', confidence: 0.9, message: 'bad side', side: 'both' },
      { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', confidence: 0.9, message: 'ok' },
    ]);
    const result = parseModelFindings(reply, FILES);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.message).toBe('ok');
    expect(result.dropped.map((entry) => entry.reason)).toEqual([
      "line 99999 is not in the diff for 'src/a.ts'",
      "invalid side 'both'",
    ]);
  });

  it('uses a longer fence when the diff itself contains triple backticks', () => {
    const diffWithFence = DIFF + '+const md = "```";\n';
    const built = buildModelReviewPrompt(diffWithFence);
    expect(built.prompt).toContain('````diff\n');
    expect(built.prompt).toContain('\n````\nReturn at most');
  });

  it('accepts fenced JSON and an object with a findings array', () => {
    const fenced = 'Here you go:\n```json\n[{"file":"src/a.ts","line":4,"category":"correctness","severity":"medium","confidence":0.6,"message":"m"}]\n```';
    expect(parseModelFindings(fenced, FILES).findings).toHaveLength(1);
    const wrapped = JSON.stringify({
      findings: [{ file: 'src/a.ts', line: 4, category: 'tests', severity: 'low', confidence: 0.4, message: 'm' }],
    });
    expect(parseModelFindings(wrapped, FILES).findings).toHaveLength(1);
  });

  it('drops invalid findings with reasons instead of coercing them', () => {
    const reply = JSON.stringify([
      { file: 'src/other.ts', line: 1, category: 'correctness', severity: 'high', confidence: 0.9, message: 'not in diff' },
      { file: 'src/a.ts', line: 0, category: 'correctness', severity: 'high', confidence: 0.9, message: 'bad line' },
      { file: 'src/a.ts', line: 3, category: 'vibes', severity: 'high', confidence: 0.9, message: 'bad category' },
      { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'catastrophic', confidence: 0.9, message: 'bad severity' },
      'not an object',
      { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', confidence: 0.9, message: 'ok' },
    ]);
    const result = parseModelFindings(reply, FILES);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.message).toBe('ok');
    expect(result.dropped.map((entry) => entry.reason)).toEqual([
      "file 'src/other.ts' is not in the diff",
      "finding on 'src/a.ts' requires a positive integer line",
      "invalid category 'vibes'",
      "invalid severity 'catastrophic'",
      'finding is not an object',
    ]);
  });

  it('defaults a missing confidence to 0.5 and clamps out-of-range values', () => {
    const reply = JSON.stringify([
      { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', message: 'no confidence' },
      { file: 'src/a.ts', line: 4, category: 'correctness', severity: 'high', confidence: 7, message: 'too high' },
      { file: 'src/a.ts', line: 4, category: 'security', severity: 'high', confidence: -2, message: 'too low' },
    ]);
    const result = parseModelFindings(reply, FILES);
    expect(result.findings.map((finding) => finding.confidence)).toEqual([0.5, 1, 0]);
  });

  it('dedupes identical findings and enforces maxFindings', () => {
    const item = { file: 'src/a.ts', line: 3, category: 'correctness', severity: 'high', confidence: 0.8, message: 'same' };
    const dup = parseModelFindings(JSON.stringify([item, item]), FILES);
    expect(dup.findings).toHaveLength(1);
    expect(dup.dropped[0]!.reason).toBe('duplicate finding');

    const many = Array.from({ length: 4 }, (_, index) => ({
      ...item,
      message: `finding ${index}`,
    }));
    const capped = parseModelFindings(JSON.stringify(many), FILES, { maxFindings: 2 });
    expect(capped.findings).toHaveLength(2);
    expect(capped.dropped).toHaveLength(2);
    expect(capped.dropped[0]!.reason).toContain('over the 2-finding limit');
  });

  it('reports unparseable replies without throwing', () => {
    expect(parseModelFindings('I think the code is fine.', FILES).dropped[0]!.reason).toContain('JSON array');
    expect(parseModelFindings('', FILES).dropped[0]!.reason).toContain('empty reply');
    expect(parseModelFindings('{"foo": 1}', FILES).dropped[0]!.reason).toContain('not a JSON array');
  });
});

describe('runModelReview', () => {
  it('calls the injected model with the system prompt and validates the reply', async () => {
    const calls: Array<{ prompt: string; system?: string; maxTokens?: number }> = [];
    const complete: CompleteFn = async (prompt, options) => {
      calls.push({ prompt, system: options?.system, maxTokens: options?.maxTokens });
      return JSON.stringify([
        { file: 'src/a.ts', line: 4, category: 'correctness', severity: 'medium', confidence: 0.7, message: 'always throws' },
      ]);
    };
    const result = await runModelReview({ diffText: DIFF, complete });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.system).toContain('JSON array only');
    expect(calls[0]!.prompt).toContain('+if (x === y)');
    expect(calls[0]!.maxTokens).toBe(2048);
    expect(result.truncated).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ file: 'src/a.ts', line: 4, source: 'model' });
    expect(result.raw).toContain('always throws');
  });

  it('propagates a model error to the caller', async () => {
    const complete: CompleteFn = async () => {
      throw new Error('provider unavailable');
    };
    await expect(runModelReview({ diffText: DIFF, complete })).rejects.toThrow('provider unavailable');
  });
});

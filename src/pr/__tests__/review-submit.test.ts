import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReviewArtifact } from '../review.js';
import type { FindingInput, ReviewArtifact } from '../types.js';
import type { GhRunner } from '../forge.js';
import {
  appendReviewAttribution,
  buildInlineReviewComments,
  submitPullRequestReview,
} from '../review-submit.js';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const OTHER_BASE = 'd'.repeat(40);
const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index abcdef1..abcdef2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' const before = true;',
  '-const oldValue = 0;',
  '+const oldValue = 1;',
  '+const added = true;',
  ' const after = true;',
].join('\n');

function artifact(findings: FindingInput[]): ReviewArtifact {
  return buildReviewArtifact({ diffText: DIFF, base: 'main', head: HEAD, findings });
}

function finding(overrides: Partial<FindingInput> = {}): FindingInput {
  return {
    file: 'src/a.ts',
    line: 3,
    category: 'correctness',
    severity: 'high',
    confidence: 0.95,
    message: 'Check this added line.',
    source: 'annotation',
    side: 'new',
    ...overrides,
  };
}

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', signal: null, timedOut: false });

function prMetadata(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 42,
    url: 'https://github.com/Dirgha-AI/dirgha/pull/42',
    baseRefName: 'main',
    baseRefOid: BASE,
    headRefOid: HEAD,
    ...overrides,
  });
}

async function successfulForge(args: string[]): Promise<ReturnType<typeof ok>> {
  if (args[0] === 'pr') return ok(prMetadata());
  return ok(JSON.stringify({ id: 9001, html_url: 'https://github.com/Dirgha-AI/dirgha/pull/42#pullrequestreview-9001' }));
}

describe('formal PR reviews', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-review-submit-test-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('maps new and old same-line annotations to native comments with agent attribution', () => {
    const review = artifact([finding(), finding({ line: 2, side: 'old', severity: 'low' })]);
    const comments = buildInlineReviewComments(review, {
      kind: 'agent',
      name: 'dirgha-b5',
      model: 'review-model',
      provider: 'local-test',
    });
    expect(comments).toHaveLength(2);
    expect(comments.map(({ path, line, side }) => ({ path, line, side }))).toEqual([
      { path: 'src/a.ts', line: 2, side: 'LEFT' },
      { path: 'src/a.ts', line: 3, side: 'RIGHT' },
    ]);
    for (const comment of comments) {
      expect(comment.body).toContain('guided step 1');
      expect(comment.body).toContain('confidence: 0.95');
      expect(comment.body).toContain('Dirgha attribution: agent dirgha-b5, model: review-model, provider: local-test');
    }
  });

  it('keeps the global step index distinct from hunk numbers repeated across files', () => {
    const review = buildReviewArtifact({
      diffText: `${DIFF}\n${[
        'diff --git a/src/b.ts b/src/b.ts',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -1 +1 @@',
        '-export const b = 0;',
        '+export const b = 1;',
      ].join('\n')}`,
      base: 'main',
      head: HEAD,
      findings: [finding(), finding({ file: 'src/b.ts', line: 1 })],
    });
    expect(review.steps.map(({ index, file, hunk }) => ({ index, file, hunk }))).toEqual([
      { index: 1, file: 'src/a.ts', hunk: 1 },
      { index: 2, file: 'src/b.ts', hunk: 1 },
    ]);
    const comments = buildInlineReviewComments(review);
    expect(comments[0]!.body).toContain('guided step 1');
    expect(comments[1]).toMatchObject({ path: 'src/b.ts', line: 1, side: 'RIGHT' });
    expect(comments[1]!.body).toContain('guided step 2');
  });

  it('uses the old repository path for LEFT comments on renamed files', () => {
    const review = buildReviewArtifact({
      diffText: [
        'diff --git a/src/old.ts b/src/new.ts',
        'similarity index 80%',
        'rename from src/old.ts',
        'rename to src/new.ts',
        '--- a/src/old.ts',
        '+++ b/src/new.ts',
        '@@ -1,2 +1 @@',
        ' const keep = true;',
        '-const remove = true;',
      ].join('\n'),
      base: 'main',
      head: HEAD,
      findings: [{ ...finding(), file: 'src/old.ts', line: 2, side: 'old' }],
    });
    expect(review.steps[0]).toMatchObject({ file: 'src/new.ts', oldFile: 'src/old.ts' });
    expect(buildInlineReviewComments(review)[0]).toMatchObject({
      path: 'src/old.ts',
      line: 2,
      side: 'LEFT',
    });
  });

  it('refuses unanchored findings and missing or mismatched guide steps', () => {
    const review = artifact([finding({ line: 99 })]);
    expect(review.findings[0]!.hunk).toBeUndefined();
    expect(() => buildInlineReviewComments(review)).toThrow(/not on a line in the diff/);
    expect(() => buildInlineReviewComments({ ...review, steps: [] })).not.toThrow(/no matching/);
    const anchored = artifact([finding()]);
    expect(() => buildInlineReviewComments({ ...anchored, steps: [] })).toThrow(/no matching guided-review step/);
    expect(() =>
      buildInlineReviewComments({ ...anchored, steps: [{ ...anchored.steps[0]!, hunk: 99 }] }),
    ).toThrow(/no matching guided-review step/);
  });

  it('includes attribution in the formal body without rewriting the guide', () => {
    const markdown = '# Review\n\n## Findings\n';
    expect(appendReviewAttribution(markdown, { kind: 'agent', name: 'dirgha-b5' })).toBe(
      '# Review\n\n## Findings\n\n---\n\n— Dirgha attribution: agent dirgha-b5\n',
    );
    expect(() => appendReviewAttribution(markdown, { kind: 'agent', name: 'agent\nhuman' })).toThrow(/single-line/);
    expect(() =>
      buildInlineReviewComments(artifact([finding()]), { kind: 'agent', name: 'agent', model: 'a\nb' }),
    ).toThrow(/single-line/);
  });

  it('never calls the forge on a dry run, including when the PR is not resolved yet', async () => {
    const gh = vi.fn<GhRunner>();
    const result = await submitPullRequestReview(gh, directory, {
      pr: 0,
      body: '# Review\n',
      event: 'COMMENT',
      comments: buildInlineReviewComments(artifact([finding()])),
      reviewer: { kind: 'agent', name: 'dirgha-b5' },
    });
    expect(gh).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      submitted: false,
      dryRun: true,
      pr: 0,
      event: 'COMMENT',
      inlineComments: 1,
      reviewer: { kind: 'agent', name: 'dirgha-b5' },
      command: ['api', 'repos/<owner>/<repo>/pulls/<pr>/reviews', '--method', 'POST', '--input', '<review.json>'],
    });
  });

  it('sends one atomic APPROVE request, bound to the exact reviewed head, and cleans up its temporary body', async () => {
    let payload: Record<string, unknown> | undefined;
    let bodyPath: string | undefined;
    const gh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'pr') return ok(prMetadata());
      bodyPath = args[args.indexOf('--input') + 1];
      expect(args).toEqual([
        'api',
        'repos/Dirgha-AI/dirgha/pulls/42/reviews',
        '--method',
        'POST',
        '--input',
        bodyPath,
      ]);
      payload = JSON.parse(await readFile(bodyPath!, 'utf8')) as Record<string, unknown>;
      return successfulForge(args);
    });
    const comments = buildInlineReviewComments(artifact([finding()]), { kind: 'agent', name: 'dirgha-b5' });
    const result = await submitPullRequestReview(gh, directory, {
      pr: 42,
      body: '# Review\n\n— Dirgha attribution: agent dirgha-b5\n',
      event: 'APPROVE',
      comments,
      expectedBaseRef: 'main',
      expectedBaseSha: BASE,
      expectedHeadSha: HEAD.toUpperCase(),
      dryRun: false,
      tmpDir: directory,
    });
    expect(payload).toEqual({ commit_id: HEAD, body: '# Review\n\n— Dirgha attribution: agent dirgha-b5\n', event: 'APPROVE', comments });
    expect(bodyPath).toContain(directory);
    await expect(readdir(directory)).resolves.toEqual([]);
    expect(result).toMatchObject({
      submitted: true,
      dryRun: false,
      pr: 42,
      event: 'APPROVE',
      reviewId: 9001,
      base: 'main',
      baseSha: BASE,
      headSha: HEAD,
      command: ['api', 'repos/Dirgha-AI/dirgha/pulls/42/reviews', '--method', 'POST', '--input', '<review.json>'],
    });
    expect(gh).toHaveBeenCalledTimes(2);
    expect(gh.mock.calls[0]![0]).toContain('number,url,baseRefName,baseRefOid,headRefOid');
  });

  it('supports request changes, empty inline sets, and a GitHub-compatible enterprise host', async () => {
    const gh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'pr') return ok(prMetadata({ url: 'https://git.example.com/Dirgha-AI/dirgha/pull/42' }));
      expect(args).toContain('--hostname');
      expect(args[args.indexOf('--hostname') + 1]).toBe('git.example.com');
      const payload = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8')) as { event: string; comments: unknown[] };
      expect(payload.event).toBe('REQUEST_CHANGES');
      expect(payload.comments).toEqual([]);
      return successfulForge(args);
    });
    const result = await submitPullRequestReview(gh, directory, {
      pr: 42,
      body: '# Changes requested\n',
      event: 'REQUEST_CHANGES',
      comments: [],
      expectedBaseRef: 'main',
      expectedBaseSha: BASE,
      expectedHeadSha: HEAD,
      dryRun: false,
    });
    expect(result).toMatchObject({ submitted: true, event: 'REQUEST_CHANGES', inlineComments: 0 });
  });

  it('refuses stale or malformed reviewed heads without submitting a review', async () => {
    let staleCalls = 0;
    const stale = vi.fn<GhRunner>(async () => {
      staleCalls += 1;
      return ok(prMetadata({ headRefOid: OTHER_HEAD }));
    });
    await expect(submitPullRequestReview(stale, directory, {
      pr: 42,
      body: '# Review\n',
      event: 'COMMENT',
      comments: [],
      expectedBaseRef: 'main',
      expectedBaseSha: BASE,
      expectedHeadSha: HEAD,
      dryRun: false,
    })).rejects.toThrow(/not the current PR head/);
    expect(staleCalls).toBe(1);
    const malformed = vi.fn<GhRunner>();
    await expect(submitPullRequestReview(malformed, directory, {
      pr: 42,
      body: '# Review\n',
      event: 'COMMENT',
      comments: [],
      expectedHeadSha: 'main',
      dryRun: false,
    })).rejects.toThrow(/full reviewed commit SHA/);
    expect(malformed).not.toHaveBeenCalled();
  });

  it('refuses wrong, stale or unverified bases before submitting a review', async () => {
    for (const [metadata, error] of [
      [{ baseRefName: 'release/x' }, /not the PR base 'release\/x'/],
      [{ baseRefOid: OTHER_BASE }, /not the current PR base/],
    ] as const) {
      const gh = vi.fn<GhRunner>(async () => ok(prMetadata(metadata)));
      await expect(submitPullRequestReview(gh, directory, {
        pr: 42,
        body: '# Review\n',
        event: 'APPROVE',
        comments: [],
        expectedBaseRef: 'main',
        expectedBaseSha: BASE,
        expectedHeadSha: HEAD,
        dryRun: false,
      })).rejects.toThrow(error);
      expect(gh).toHaveBeenCalledTimes(1);
      expect(gh.mock.calls[0]![0][0]).toBe('pr');
    }
    const missing = vi.fn<GhRunner>();
    await expect(submitPullRequestReview(missing, directory, {
      pr: 42,
      body: '# Review\n',
      event: 'APPROVE',
      comments: [],
      expectedHeadSha: HEAD,
      dryRun: false,
    })).rejects.toThrow(/base ref and full base commit SHA/);
    expect(missing).not.toHaveBeenCalled();
  });

  it('fails closed on invalid PR metadata or an explicit repository mismatch', async () => {
    for (const [metadata, repo, error] of [
      [{ number: 43 }, undefined, /does not identify PR #42/],
      [{ url: 'https://github.com/Dirgha-AI/dirgha/issues/42' }, undefined, /does not identify PR #42/],
      [{ headRefOid: 'not-a-sha' }, undefined, /no valid head SHA/],
      [{ baseRefName: '' }, undefined, /no valid base branch/],
      [{ baseRefOid: 'not-a-sha' }, undefined, /no valid base SHA/],
      [{}, 'other/repository', /does not match --repo/],
      [{ url: 'file:///tmp/not-a-pr' }, undefined, /HTTP\(S\)/],
    ] as const) {
      const gh = vi.fn<GhRunner>(async () => ok(prMetadata(metadata)));
      await expect(submitPullRequestReview(gh, directory, {
        pr: 42,
        body: '# Review\n',
        event: 'COMMENT',
        comments: [],
        ...(repo ? { repo } : {}),
        expectedBaseRef: 'main',
        expectedBaseSha: BASE,
        expectedHeadSha: HEAD,
        dryRun: false,
      })).rejects.toThrow(error);
      expect(gh).toHaveBeenCalledTimes(1);
      expect(gh.mock.calls[0]![0][0]).toBe('pr');
    }
    await expect(submitPullRequestReview(vi.fn<GhRunner>(), directory, {
      pr: 42,
      body: '# Review\n',
      event: 'COMMENT',
      comments: [],
      repo: 'invalid',
      dryRun: false,
    })).rejects.toThrow(/owner\/name/);
  });

  it('propagates the forge failure and removes the temporary request body', async () => {
    const gh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'pr') return ok(prMetadata());
      return { ...ok(''), exitCode: 1, stderr: '422 Validation Failed: commit does not match' };
    });
    await expect(submitPullRequestReview(gh, directory, {
      pr: 42,
      body: '# Review\n',
      event: 'APPROVE',
      comments: [],
      expectedBaseRef: 'main',
      expectedBaseSha: BASE,
      expectedHeadSha: HEAD,
      dryRun: false,
      tmpDir: directory,
    })).rejects.toThrow(/422 Validation Failed/);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it('rejects malformed input and a failed PR lookup before any write', async () => {
    const gh = vi.fn<GhRunner>(async () => ({ ...ok(''), exitCode: 1, stderr: 'not found' }));
    await expect(submitPullRequestReview(gh, directory, {
      pr: 42,
      body: '# Review\n',
      event: 'APPROVE',
      comments: [],
      expectedBaseRef: 'main',
      expectedBaseSha: BASE,
      expectedHeadSha: HEAD,
      dryRun: false,
    })).rejects.toThrow(/not found/);
    expect(gh).toHaveBeenCalledTimes(1);
    for (const options of [
      { pr: 0, expectedBaseRef: 'main', expectedBaseSha: BASE, expectedHeadSha: HEAD },
      { pr: 1, expectedBaseRef: 'main', expectedBaseSha: BASE, expectedHeadSha: HEAD, body: ' ' },
      { pr: 1, expectedBaseRef: 'main', expectedBaseSha: BASE, expectedHeadSha: HEAD, event: 'MERGE' },
      { pr: 1, expectedBaseRef: 'main', expectedBaseSha: BASE, expectedHeadSha: HEAD, comments: [{ path: '', line: 0, side: 'RIGHT', body: '' }] },
    ]) {
      await expect(submitPullRequestReview(vi.fn<GhRunner>(), directory, {
        body: '# Review\n', event: 'COMMENT', comments: [], dryRun: false, ...options,
      })).rejects.toThrow();
    }
    await writeFile(join(directory, 'keep.txt'), 'existing data\n', 'utf8');
    await expect(readFile(join(directory, 'keep.txt'), 'utf8')).resolves.toBe('existing data\n');
  });
});

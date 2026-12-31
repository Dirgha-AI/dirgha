import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../../../git/runner.js';
import { buildReviewArtifact } from '../../../pr/review.js';
import type { GhRunner } from '../../../pr/forge.js';
import { createMergeSubcommand } from '../merge.js';
import { createPrSubcommand } from '../pr.js';

const HEAD = 'a'.repeat(40);
const BASE = 'c'.repeat(40);
const OTHER_BASE = 'd'.repeat(40);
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
const ANNOTATIONS = [{
  file: 'src/a.ts', line: 2, category: 'correctness', severity: 'high', confidence: 0.9,
  message: 'Check the changed value.', source: 'annotation',
}];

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
    get stdout() { return out.join(''); },
    get stderr() { return err.join(''); },
    restore: () => { outSpy.mockRestore(); errSpy.mockRestore(); },
  };
}

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', signal: null, timedOut: false });

function reviewedDiffGitRunner(headSha = HEAD, headName = 'topic'): CommandRunner {
  return async (_command, args) => {
    if (args[0] === 'branch') return ok(`${headName}\n`);
    if (args[0] === 'rev-parse') return ok(`${args[3]?.startsWith('main') ? BASE : headSha}\n`);
    if (args[0] === 'diff') return ok(DIFF);
    throw new Error(`Unexpected git request: ${args.join(' ')}`);
  };
}

describe('dirgha pr formal review and merge workflow', () => {
  let directory: string;
  let diffPath: string;
  let annotationsPath: string;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dirgha-pr-review-b5-'));
    diffPath = join(directory, 'change.diff');
    annotationsPath = join(directory, 'annotations.json');
    await writeFile(diffPath, DIFF, 'utf8');
    await writeFile(annotationsPath, JSON.stringify(ANNOTATIONS), 'utf8');
    output = captureOutput();
  });

  afterEach(async () => {
    output.restore();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('submits a single atomic request-changes review with anchored comments and a signed agent receipt', async () => {
    let payload: Record<string, unknown> | undefined;
    const gh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'pr') {
        return ok(JSON.stringify({
          number: 42,
          url: 'https://github.com/Dirgha-AI/dirgha/pull/42',
          baseRefName: 'main',
          baseRefOid: BASE,
          headRefOid: HEAD,
        }));
      }
      payload = JSON.parse(await readFile(args[args.indexOf('--input') + 1]!, 'utf8')) as Record<string, unknown>;
      return ok(JSON.stringify({ id: 78, html_url: 'https://github.com/Dirgha-AI/dirgha/pull/42#pullrequestreview-78' }));
    });
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const keyPath = join(directory, 'private.pem');
    const receiptPath = join(directory, 'receipt.json');
    const mdPath = join(directory, 'review.md');
    const jsonPath = join(directory, 'review.json');
    await writeFile(keyPath, key, { encoding: 'utf8', mode: 0o600 });
    const git = vi.fn<CommandRunner>(reviewedDiffGitRunner());
    const pr = createPrSubcommand({ reviewGhRunner: gh, reviewGitRunner: git });
    const status = await pr.run([
      'review', '--head=topic', `--annotations=${annotationsPath}`,
      '--post', '--inline', '--request-changes', '--pr=42', '--repo=Dirgha-AI/dirgha',
      `--head-sha=${HEAD}`, '--as-agent=dirgha-b5', '--json',
      `--md=${mdPath}`, `--out=${jsonPath}`, `--receipt-out=${receiptPath}`,
      `--key=${keyPath}`, '--key-id=b5-test',
    ], { cwd: directory });
    expect(status).toBe(0);
    expect(git.mock.calls).toEqual([
      ['git', ['rev-parse', '--verify', '--end-of-options', 'topic^{commit}'], { cwd: directory }],
      ['git', ['rev-parse', '--verify', '--end-of-options', 'main^{commit}'], { cwd: directory }],
      ['git', ['diff', '--no-color', '--unified=3', '--end-of-options', `${BASE}...${HEAD}`], { cwd: directory }],
    ]);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(payload).toMatchObject({ commit_id: HEAD, event: 'REQUEST_CHANGES' });
    const comments = payload!.comments as Array<{ path: string; line: number; side: string; body: string }>;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ path: 'src/a.ts', line: 2, side: 'RIGHT' });
    expect(comments[0]!.body).toContain('Dirgha attribution: agent dirgha-b5');
    expect(payload!.body).toContain('# Review: `main`...`topic`');
    expect(payload!.body).toContain('Dirgha attribution: agent dirgha-b5');
    expect(await readFile(mdPath, 'utf8')).toBe(payload!.body);
    const response = JSON.parse(output.stdout) as {
      artifact: { steps: Array<{ file: string; index: number; hunk: number }> };
      post: { submitted: boolean; event: string; base: string; baseSha: string; reviewer: { kind: string; name: string } };
    };
    expect(response.artifact.steps).toEqual([expect.objectContaining({ file: 'src/a.ts', index: 1, hunk: 1 })]);
    expect(response.post).toMatchObject({
      submitted: true, event: 'REQUEST_CHANGES', base: 'main', baseSha: BASE,
      reviewer: { kind: 'agent', name: 'dirgha-b5' },
    });
    expect(response.artifact).toMatchObject({ baseSha: BASE, headSha: HEAD });
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as {
      payload: { base_sha: string; head_sha: string; reviewer: { kind: string; name: string } };
    };
    expect(receipt.payload).toMatchObject({ base_sha: BASE, head_sha: HEAD });
    expect(receipt.payload.reviewer).toEqual({ kind: 'agent', name: 'dirgha-b5' });
    expect(output.stderr).toContain(`Submitted REQUEST_CHANGES review to PR #42 on ${HEAD} with 1 inline comment(s).`);
  });

  it('dry-runs an inline approval without a PR lookup, submission or required head flag', async () => {
    const gh = vi.fn<GhRunner>();
    const pr = createPrSubcommand({ reviewGhRunner: gh });
    expect(await pr.run([
      'review', `--diff=${diffPath}`, `--annotations=${annotationsPath}`,
      '--post', '--inline', '--approve', '--as-agent=dirgha-b5', '--dry-run', '--json',
    ], { cwd: directory })).toBe(0);
    expect(gh).not.toHaveBeenCalled();
    const response = JSON.parse(output.stdout) as { post: { submitted: boolean; dryRun: boolean; event: string; pr: number; inlineComments: number } };
    expect(response.post).toMatchObject({ submitted: false, dryRun: true, event: 'APPROVE', pr: 0, inlineComments: 1 });
    expect(output.stderr).toContain('No forge calls were made.');
  });

  it('retains ordinary guided-review PR comments unless native review is requested', async () => {
    let postedBody = '';
    const gh = vi.fn<GhRunner>(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({ number: 42 }));
      if (args[0] === 'pr' && args[1] === 'comment') {
        postedBody = await readFile(args[args.indexOf('--body-file') + 1]!, 'utf8');
        return ok('');
      }
      throw new Error(`Unexpected forge request: ${args.join(' ')}`);
    });
    const out = join(directory, 'review.json');
    const pr = createPrSubcommand({ reviewGhRunner: gh });
    expect(await pr.run([
      'review', `--diff=${diffPath}`, `--annotations=${annotationsPath}`, `--out=${out}`,
      '--post', '--pr=42', '--json',
    ], { cwd: directory })).toBe(0);
    expect(postedBody).toContain('### F1 — high / correctness');
    expect(postedBody).not.toContain('Dirgha attribution:');
    expect(JSON.parse(output.stdout).artifact).toEqual(buildReviewArtifact({
      diffText: DIFF, base: 'main', head: 'worktree', findings: ANNOTATIONS,
    }));
    expect(JSON.parse(output.stdout).post).toMatchObject({ posted: true, pr: 42 });
    expect(gh.mock.calls.some(([args]) => args[0] === 'api')).toBe(false);
  });

  it('proves generated-diff head provenance and rejects unverifiable files before forge writes', async () => {
    const gh = vi.fn<GhRunner>();
    const fromFile = createPrSubcommand({ reviewGhRunner: gh });
    expect(await fromFile.run([
      'review', `--diff=${diffPath}`, '--post', '--approve', '--head-sha=' + HEAD, '--pr=42',
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('require a Git-collected diff with verified base/head provenance');
    const git = vi.fn<CommandRunner>(reviewedDiffGitRunner('c'.repeat(40)));
    const fromWrongHead = createPrSubcommand({ reviewGhRunner: gh, reviewGitRunner: git });
    expect(await fromWrongHead.run([
      'review', '--head=old-topic', '--post', '--approve', '--head-sha=' + HEAD, '--pr=42',
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('does not match --head-sha');
    expect(git.mock.lastCall?.[1].at(-1)).toBe(`${BASE}...${'c'.repeat(40)}`);
    expect(gh).not.toHaveBeenCalled();
  });

  it('rejects a wrong or stale PR base before a formal forge write', async () => {
    for (const [metadata, error] of [
      [{ baseRefName: 'release/x' }, /not the PR base/],
      [{ baseRefOid: OTHER_BASE }, /not the current PR base/],
    ] as const) {
      const gh = vi.fn<GhRunner>(async () => ok(JSON.stringify({
        number: 42,
        url: 'https://github.com/Dirgha-AI/dirgha/pull/42',
        baseRefName: 'main',
        baseRefOid: BASE,
        headRefOid: HEAD,
        ...metadata,
      })));
      const pr = createPrSubcommand({ reviewGhRunner: gh, reviewGitRunner: reviewedDiffGitRunner() });
      expect(await pr.run([
        'review', '--head=topic', '--post', '--approve', '--pr=42', `--head-sha=${HEAD}`,
      ], { cwd: directory })).toBe(1);
      expect(output.stderr).toMatch(error);
      expect(gh).toHaveBeenCalledTimes(1);
      expect(gh.mock.calls.some(([args]) => args[0] === 'api')).toBe(false);
    }
  });

  it('rejects contradictory decisions, unanchored inline comments and a missing live head before forge writes', async () => {
    const gh = vi.fn<GhRunner>();
    const pr = createPrSubcommand({ reviewGhRunner: gh });
    expect(await pr.run([
      'review', `--diff=${diffPath}`, '--post', '--approve', '--request-changes',
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('mutually exclusive');
    await writeFile(annotationsPath, JSON.stringify([{ ...ANNOTATIONS[0], line: 99 }]), 'utf8');
    expect(await pr.run([
      'review', `--diff=${diffPath}`, `--annotations=${annotationsPath}`, '--post', '--inline', '--dry-run',
      '--pr=42', `--head-sha=${HEAD}`,
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('not on a line in the diff');
    await writeFile(annotationsPath, JSON.stringify(ANNOTATIONS), 'utf8');
    expect(await pr.run([
      'review', `--diff=${diffPath}`, `--annotations=${annotationsPath}`, '--post', '--approve', '--pr=42',
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('requires --head-sha');
    expect(gh).not.toHaveBeenCalled();
  });

  it('rejects --as-agent without a value or a misleading multiline identity', async () => {
    const pr = createPrSubcommand();
    expect(await pr.run(['review', `--diff=${diffPath}`, '--as-agent'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('--as-agent requires');
    expect(await pr.run(['review', `--diff=${diffPath}`, '--as-agent=true'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('--as-agent requires');
    expect(await pr.run(['review', `--diff=${diffPath}`, '--as-agent=agent\nhuman'], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('single-line');
  });

  it('accepts a space-separated agent identity', async () => {
    const pr = createPrSubcommand();
    const md = join(directory, 'space-agent.md');
    expect(await pr.run([
      'review', `--diff=${diffPath}`, '--as-agent', 'dirgha-b5', `--md=${md}`,
    ], { cwd: directory })).toBe(0);
    expect(await readFile(md, 'utf8')).toContain('Dirgha attribution: agent dirgha-b5');
  });

  it('routes pr merge exclusively through the existing deterministic merge gate', async () => {
    const reviewPath = join(directory, 'review.json');
    await writeFile(reviewPath, JSON.stringify(buildReviewArtifact({ diffText: DIFF, base: 'main', head: HEAD })), 'utf8');
    const gh = vi.fn<CommandRunner>(async (_command, args) => {
      if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({
        number: 42,
        title: 'Reviewed change',
        author: { login: 'dirgha-author' },
        baseRefName: 'main',
        headRefOid: HEAD,
        mergeable: 'MERGEABLE',
        isDraft: false,
        statusCheckRollup: [{ context: 'ci', state: 'SUCCESS' }],
        reviews: [
          { author: { login: 'Reviewer-One' }, state: 'CHANGES_REQUESTED', commit: { oid: 'b'.repeat(40) } },
          { author: { login: 'reviewer-one' }, state: 'APPROVED', commit: { oid: HEAD } },
        ],
        files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts' }],
      }));
      throw new Error(`Unexpected forge request: ${args.join(' ')}`);
    });
    const pr = createPrSubcommand({ merge: createMergeSubcommand({ runner: gh }) });
    expect(await pr.run([
      'merge', '--pr=42', '--repo=Dirgha-AI/dirgha', `--review=${reviewPath}`,
      `--diff=${diffPath}`, '--reviewer=independent-reviewer', '--json',
    ], { cwd: directory })).toBe(0);
    const result = JSON.parse(output.stdout) as { dry_run: boolean; verdict: string; merged: boolean };
    expect(result).toMatchObject({ dry_run: true, verdict: 'allow', merged: false });
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gh.mock.calls[0]![1].slice(0, 2)).toEqual(['pr', 'view']);
  });

  it('does not call gh pr merge when a requested-change review blocks --apply', async () => {
    const reviewPath = join(directory, 'review.json');
    await writeFile(reviewPath, JSON.stringify(buildReviewArtifact({ diffText: DIFF, base: 'main', head: HEAD })), 'utf8');
    const gh = vi.fn<CommandRunner>(async (_command, args) => {
      if (args[0] === 'pr' && args[1] === 'view') return ok(JSON.stringify({
        number: 42,
        author: { login: 'dirgha-author' },
        baseRefName: 'main',
        headRefOid: HEAD,
        mergeable: 'MERGEABLE',
        isDraft: false,
        statusCheckRollup: [{ context: 'ci', state: 'SUCCESS' }],
        reviews: [
          { author: { login: 'Reviewer-One' }, state: 'CHANGES_REQUESTED', commit: { oid: HEAD } },
          { author: { login: 'Reviewer-Two' }, state: 'APPROVED', commit: { oid: HEAD } },
        ],
        files: [{ path: 'CHANGELOG.md' }, { path: 'src/a.ts' }],
      }));
      throw new Error(`Unexpected forge request: ${args.join(' ')}`);
    });
    const pr = createPrSubcommand({ merge: createMergeSubcommand({ runner: gh }) });
    expect(await pr.run([
      'merge', '--pr=42', '--repo=Dirgha-AI/dirgha', `--review=${reviewPath}`,
      `--diff=${diffPath}`, '--reviewer=independent-reviewer', '--apply', '--json',
    ], { cwd: directory })).toBe(1);
    expect(output.stderr).toContain('no_outstanding_change_requests');
    expect(gh.mock.calls.some(([, args]) => args[0] === 'pr' && args[1] === 'merge')).toBe(false);
    expect(gh).toHaveBeenCalledTimes(1);
  });

  it('shares the merge gate help without opening a second execution path', async () => {
    const gh = vi.fn<CommandRunner>();
    const pr = createPrSubcommand({ merge: createMergeSubcommand({ runner: gh }) });
    expect(await pr.run(['merge', '--help'], { cwd: directory })).toBe(0);
    expect(output.stdout).toContain('Usage: dirgha merge check');
    expect(gh).not.toHaveBeenCalled();
  });
});

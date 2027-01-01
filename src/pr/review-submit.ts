/**
 * pr/review-submit.ts — atomic formal reviews with anchored inline comments.
 *
 * GitHub-compatible forges are addressed through `gh api`. Every submitted
 * review is pinned to the PR's current base and head commits, and all inline
 * comments are created in the same request as APPROVE / REQUEST_CHANGES /
 * COMMENT. Dry runs are pure: they neither resolve a PR nor call the forge.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult } from '../git/runner.js';
import type { GhRunner } from './forge.js';
import type { PrReviewer } from './receipt.js';
import { ReviewAnnotationError, StackModelError, type ReviewArtifact } from './types.js';

export type ReviewSubmissionEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface InlineReviewComment {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  body: string;
}

export interface ReviewSubmissionResult {
  submitted: boolean;
  dryRun: boolean;
  pr: number;
  event: ReviewSubmissionEvent;
  inlineComments: number;
  reviewer?: PrReviewer;
  command: string[];
  base?: string;
  baseSha?: string;
  headSha?: string;
  reviewId?: number;
  reviewUrl?: string;
  detail?: string;
}

export interface SubmitPullRequestReviewOptions {
  pr: number;
  body: string;
  event: ReviewSubmissionEvent;
  comments: InlineReviewComment[];
  /** Explicit owner/name; otherwise parsed from the forge PR URL. */
  repo?: string;
  /** Exact base ref and commit whose three-dot diff was reviewed; required live. */
  expectedBaseRef?: string;
  expectedBaseSha?: string;
  /** The head commit whose diff was actually reviewed; required for live submission. */
  expectedHeadSha?: string;
  /** Declared authoring identity, not an assertion about the authenticated forge account. */
  reviewer?: PrReviewer;
  dryRun?: boolean;
  /** Test/embedding override for the process-private temporary-file parent. */
  tmpDir?: string;
  run?: GhRunner;
}

function validateAttribution(reviewer: PrReviewer): void {
  if (!reviewer.name.trim() || /[\r\n]/.test(reviewer.name)) {
    throw new StackModelError('Reviewer attribution requires a non-empty, single-line name.');
  }
  if ([reviewer.model, reviewer.provider].some((value) => value !== undefined && /[\r\n]/.test(value))) {
    throw new StackModelError('Reviewer attribution model and provider must be single-line values.');
  }
}

function attributionSuffix(reviewer?: PrReviewer): string {
  if (!reviewer) return '';
  validateAttribution(reviewer);
  const model = reviewer.model ? `, model: ${reviewer.model}` : '';
  const provider = reviewer.provider ? `, provider: ${reviewer.provider}` : '';
  return `\n\n— Dirgha attribution: ${reviewer.kind} ${reviewer.name}${model}${provider}`;
}

/** Append the CLI-declared reviewer identity; it does not impersonate the forge account. */
export function appendReviewAttribution(markdown: string, reviewer: PrReviewer): string {
  return `${markdown.trimEnd()}\n\n---${attributionSuffix(reviewer)}\n`;
}

/** Validate and translate anchored artifact findings into forge review comments. */
export function buildInlineReviewComments(
  artifact: ReviewArtifact,
  reviewer?: PrReviewer,
): InlineReviewComment[] {
  return artifact.findings.map((finding) => {
    if (finding.hunk === undefined) {
      throw new ReviewAnnotationError(
        `Inline finding ${finding.id} (${finding.file}:${finding.line}) is not on a line in the diff.`,
      );
    }
    const step = artifact.steps.find(
      (candidate) =>
        candidate.hunk === finding.hunk &&
        (candidate.file === finding.file || (finding.side === 'old' && candidate.oldFile === finding.file)),
    );
    if (!step) {
      throw new ReviewAnnotationError(
        `Inline finding ${finding.id} (${finding.file}:${finding.line}) has no matching guided-review step.`,
      );
    }
    const source = finding.source ? `, source: ${finding.source}` : '';
    const message = finding.message.trim() || 'Review this line.';
    return {
      path: finding.side === 'old' ? (step.oldFile ?? step.file) : step.file,
      line: finding.line,
      side: finding.side === 'old' ? 'LEFT' : 'RIGHT',
      body:
        `**${finding.id} · ${finding.severity} / ${finding.category}** ` +
        `(guided step ${step.index}, confidence: ${finding.confidence.toFixed(2)}${source})\n\n` +
        message +
        attributionSuffix(reviewer),
    };
  });
}

function validateRepo(repo: string): string {
  const trimmed = repo.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    throw new StackModelError('--repo must use the owner/name form.');
  }
  return trimmed;
}

function parsePrUrl(raw: string, pr: number): { repo: string; hostname: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new StackModelError('Forge PR metadata has an invalid URL; cannot resolve the review endpoint.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new StackModelError('Forge PR URL must use HTTP(S); cannot resolve the review endpoint.');
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  if (!match || Number(match[3]) !== pr) {
    throw new StackModelError(`Forge PR URL does not identify PR #${pr}; refusing to submit the review.`);
  }
  return { repo: `${match[1]}/${match[2]}`, hostname: url.host };
}

interface ReviewTarget {
  repo: string;
  hostname: string;
  baseRefName: string;
  baseSha: string;
  headSha: string;
}

function assertExpectedBase(target: ReviewTarget, expectedBaseRef: string, expectedBaseSha: string): void {
  if (!expectedBaseRef.trim() || !/^[0-9a-f]{40}$/i.test(expectedBaseSha)) {
    throw new StackModelError('Live review submission requires the exact Git base ref and full base commit SHA.');
  }
  if (target.baseRefName !== expectedBaseRef) {
    throw new StackModelError(
      `The reviewed base '${expectedBaseRef}' is not the PR base '${target.baseRefName}'; refusing a wrong-base review submission.`,
    );
  }
  if (target.baseSha.toLowerCase() !== expectedBaseSha.toLowerCase()) {
    throw new StackModelError(
      `The reviewed base ${expectedBaseSha} is not the current PR base ${target.baseSha}; fetch and review the current base before submitting.`,
    );
  }
}

function assertExpectedHead(target: ReviewTarget, expectedHeadSha: string): void {
  if (!/^[0-9a-f]{40}$/i.test(expectedHeadSha)) {
    throw new StackModelError('Live review submission requires --head-sha=<full reviewed commit SHA>.');
  }
  if (target.headSha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    throw new StackModelError(
      `The reviewed head ${expectedHeadSha} is not the current PR head ${target.headSha}; refusing a stale review submission.`,
    );
  }
}

async function resolveReviewTarget(
  gh: GhRunner,
  cwd: string,
  pr: number,
  explicitRepo?: string,
): Promise<ReviewTarget> {
  const repoArgs = explicitRepo ? ['--repo', explicitRepo] : [];
  const result = await gh(
    ['pr', 'view', String(pr), ...repoArgs, '--json', 'number,url,baseRefName,baseRefOid,headRefOid'],
    { cwd },
  );
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new StackModelError(
      `Could not resolve PR #${pr} for review submission (exit ${result.exitCode})${detail ? `: ${detail}` : ''}.`,
    );
  }
  let view: { number?: unknown; url?: unknown; baseRefName?: unknown; baseRefOid?: unknown; headRefOid?: unknown };
  try {
    view = JSON.parse(result.stdout) as typeof view;
  } catch {
    throw new StackModelError('Forge PR metadata is not valid JSON; refusing to submit the review.');
  }
  if (view.number !== pr || typeof view.url !== 'string') {
    throw new StackModelError(`Forge metadata does not identify PR #${pr}; refusing to submit the review.`);
  }
  if (typeof view.baseRefName !== 'string' || view.baseRefName.trim() === '') {
    throw new StackModelError('Forge PR metadata has no valid base branch; refusing a wrong-base review submission.');
  }
  if (typeof view.baseRefOid !== 'string' || !/^[0-9a-f]{40}$/i.test(view.baseRefOid)) {
    throw new StackModelError('Forge PR metadata has no valid base SHA; refusing a stale review submission.');
  }
  if (typeof view.headRefOid !== 'string' || !/^[0-9a-f]{40}$/i.test(view.headRefOid)) {
    throw new StackModelError('Forge PR metadata has no valid head SHA; refusing a stale review submission.');
  }
  const parsed = parsePrUrl(view.url, pr);
  if (explicitRepo && parsed.repo.toLowerCase() !== explicitRepo.toLowerCase()) {
    throw new StackModelError(
      `Forge PR repository '${parsed.repo}' does not match --repo '${explicitRepo}'.`,
    );
  }
  return {
    repo: explicitRepo ?? parsed.repo,
    hostname: parsed.hostname,
    baseRefName: view.baseRefName,
    baseSha: view.baseRefOid,
    headSha: view.headRefOid,
  };
}

function reviewCommand(target: ReviewTarget | undefined, pr: number, file: string): string[] {
  const apiPath = `repos/${target?.repo ?? '<owner>/<repo>'}/pulls/${target ? pr : '<pr>'}/reviews`;
  return [
    'api',
    ...(target && target.hostname !== 'github.com' ? ['--hostname', target.hostname] : []),
    apiPath,
    '--method',
    'POST',
    '--input',
    file,
  ];
}

async function runForge(gh: GhRunner, args: string[], cwd: string): Promise<CommandResult> {
  return gh(args, { cwd });
}

/**
 * Submit a formal review atomically, or return an exact dry-run command plan.
 * The temporary JSON is private to this process and is always removed.
 */
export async function submitPullRequestReview(
  gh: GhRunner,
  cwd: string,
  options: SubmitPullRequestReviewOptions,
): Promise<ReviewSubmissionResult> {
  const dryRun = options.dryRun ?? true;
  if (!dryRun && (!Number.isInteger(options.pr) || options.pr < 1)) {
    throw new StackModelError('A positive pull-request number is required to submit a review.');
  }
  if (!['APPROVE', 'REQUEST_CHANGES', 'COMMENT'].includes(options.event)) {
    throw new StackModelError(`Unsupported review event '${String(options.event)}'.`);
  }
  if (typeof options.body !== 'string' || options.body.trim() === '') {
    throw new StackModelError('Review body is empty.');
  }
  for (const comment of options.comments) {
    if (
      !comment.path ||
      !Number.isInteger(comment.line) ||
      comment.line < 1 ||
      !comment.body.trim() ||
      (comment.side !== 'LEFT' && comment.side !== 'RIGHT')
    ) {
      throw new ReviewAnnotationError('Every inline review comment requires a path, positive line, side and body.');
    }
  }
  const explicitRepo = options.repo === undefined ? undefined : validateRepo(options.repo);
  if (options.reviewer) validateAttribution(options.reviewer);
  if (!dryRun && !/^[0-9a-f]{40}$/i.test(options.expectedHeadSha ?? '')) {
    throw new StackModelError('Live review submission requires --head-sha=<full reviewed commit SHA>.');
  }
  if (!dryRun && (!options.expectedBaseRef?.trim() || !/^[0-9a-f]{40}$/i.test(options.expectedBaseSha ?? ''))) {
    throw new StackModelError('Live review submission requires the exact Git base ref and full base commit SHA.');
  }
  if (dryRun) {
    return {
      submitted: false,
      dryRun: true,
      pr: options.pr,
      event: options.event,
      inlineComments: options.comments.length,
      ...(options.reviewer ? { reviewer: options.reviewer } : {}),
      command: reviewCommand(undefined, options.pr, '<review.json>'),
    };
  }

  const target = await resolveReviewTarget(gh, cwd, options.pr, explicitRepo);
  assertExpectedBase(target, options.expectedBaseRef ?? '', options.expectedBaseSha ?? '');
  assertExpectedHead(target, options.expectedHeadSha ?? '');
  const dir = await mkdtemp(join(options.tmpDir ?? tmpdir(), 'dirgha-pr-review-'));
  const file = join(dir, 'review.json');
  const command = reviewCommand(target, options.pr, file);
  try {
    const payload = {
      commit_id: target.headSha,
      body: options.body.endsWith('\n') ? options.body : `${options.body}\n`,
      event: options.event,
      comments: options.comments,
    };
    await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const result = await runForge(gh, command, cwd);
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new StackModelError(
        `Could not submit the ${options.event} review to PR #${options.pr} (exit ${result.exitCode})${detail ? `: ${detail}` : ''}.`,
      );
    }

    let response: { id?: unknown; html_url?: unknown } | undefined;
    try {
      response = JSON.parse(result.stdout) as typeof response;
    } catch {
      // A successful forge response may be empty or text. The review did land;
      // do not turn an unparseable success into an unsafe retry instruction.
    }
    return {
      submitted: true,
      dryRun: false,
      pr: options.pr,
      event: options.event,
      inlineComments: options.comments.length,
      ...(options.reviewer ? { reviewer: options.reviewer } : {}),
      command: reviewCommand(target, options.pr, '<review.json>'),
      base: target.baseRefName,
      baseSha: target.baseSha,
      headSha: target.headSha,
      ...(typeof response?.id === 'number' ? { reviewId: response.id } : {}),
      ...(typeof response?.html_url === 'string' ? { reviewUrl: response.html_url } : {}),
      ...(result.stdout.trim() ? {} : { detail: 'forge returned no review metadata' }),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * pr/ship.ts — one-command pull-request loop: push → open → review → post.
 *
 * Dry run by default: every step is planned and the exact argv is returned
 * without pushing, opening a pull request or posting a comment. `apply: true`
 * performs the steps in order and stops on the first failure. The loop never
 * commits, never force-pushes and never merges.
 */

import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import {
  draftPullRequest,
  pushBranch,
  submitPullRequest,
  type PullRequestDraft,
} from '../git/pr.js';
import {
  defaultGhRunner,
  findPullRequestForBranch,
  postPullRequestComment,
  type GhRunner,
  type PullRequestRef,
} from './forge.js';
import { buildReviewArtifact, collectReviewDiff, renderReviewMarkdown } from './review.js';
import type { FindingInput, ReviewArtifact } from './types.js';

export interface ShipOptions {
  cwd: string;
  base?: string;
  head?: string;
  title?: string;
  body?: string;
  summary?: string;
  /** Perform the steps. Default false: plan only. */
  apply?: boolean;
  /** Post the review as a PR comment (default true). */
  postReview?: boolean;
  annotations?: FindingInput[];
  gitRunner?: CommandRunner;
  ghRunner?: GhRunner;
  tmpDir?: string;
}

export type ShipStepId = 'push' | 'open' | 'review' | 'post';
export type ShipStepStatus = 'planned' | 'done' | 'skipped' | 'failed';

export interface ShipStep {
  id: ShipStepId;
  status: ShipStepStatus;
  detail: string;
  command?: string[];
}

export interface ShipResult {
  dryRun: boolean;
  branch: string;
  base: string;
  draft: PullRequestDraft;
  pullRequest: { number?: number; url?: string; created: boolean; existing: boolean };
  review: {
    files: number;
    hunks: number;
    findings: number;
    diffSha256: string;
    markdown: string;
  };
  steps: ShipStep[];
}

function prNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const match = /\/pull\/(\d+)/.exec(url);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function displayArg(arg: string): string {
  if (arg.includes('\n')) return '<multiline>';
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Format an argv for display: multiline args collapse to <multiline>, others are shell-quoted. */
export function formatCommand(command: readonly string[]): string {
  return command.map(displayArg).join(' ');
}

/** Render a ship result as a stable human-readable plan/report. */
export function renderShipResult(result: ShipResult): string {
  const lines: string[] = [];
  lines.push(
    `${result.dryRun ? 'Ship plan (dry run)' : 'Ship result'} for \`${result.branch}\` -> \`${result.base}\``,
  );
  for (const step of result.steps) {
    lines.push(`  [${step.status}] ${step.id}: ${step.detail}`);
    if (step.command && step.command.length > 0) {
      lines.push(`      $ ${formatCommand(step.command)}`);
    }
  }
  if (result.dryRun) {
    lines.push('Nothing was pushed, opened or posted. Re-run with --apply to perform these steps.');
  }
  return `${lines.join('\n')}\n`;
}

export async function runShip(options: ShipOptions): Promise<ShipResult> {
  const cwd = options.cwd;
  const base = options.base ?? 'main';
  const apply = options.apply === true;
  const postReview = options.postReview !== false;
  const git = options.gitRunner ?? execCommandRunner;
  const gh = options.ghRunner ?? defaultGhRunner;
  const steps: ShipStep[] = [];

  const draft = await draftPullRequest({
    cwd,
    base,
    branch: options.head,
    title: options.title,
    body: options.body,
    summary: options.summary,
    gitRunner: git,
  });

  let existing: PullRequestRef | null = null;
  let lookupNote = '';
  try {
    existing = await findPullRequestForBranch(gh, cwd, draft.head);
  } catch (error) {
    if (apply) throw error;
    lookupNote = ` (lookup skipped: ${error instanceof Error ? error.message : String(error)})`;
  }

  const push = await pushBranch({ cwd, branch: draft.head, gitRunner: git, dryRun: !apply });
  steps.push({
    id: 'push',
    status: apply ? 'done' : 'planned',
    detail: apply
      ? `pushed ${draft.head} to ${push.remote}`
      : `would push ${draft.head} to ${push.remote}`,
    command: ['git', ...push.command],
  });

  let number = existing?.number;
  let url = existing?.url;
  let created = false;
  if (existing) {
    steps.push({
      id: 'open',
      status: 'skipped',
      detail: `PR #${existing.number} is already open for '${draft.head}'${existing.url ? ` (${existing.url})` : ''}`,
    });
  } else if (apply) {
    const submitted = await submitPullRequest(draft, gh, { cwd, dryRun: false });
    if (submitted.dryRun) throw new Error('submitPullRequest returned a dry-run result during apply.');
    url = submitted.url;
    number = prNumberFromUrl(url);
    created = true;
    steps.push({
      id: 'open',
      status: 'done',
      detail: `opened PR${number ? ` #${number}` : ''}: ${url}`,
      command: ['gh', ...draft.command],
    });
  } else {
    steps.push({
      id: 'open',
      status: 'planned',
      detail: `would open a pull request for '${draft.head}' -> '${draft.base}'${lookupNote}`,
      command: ['gh', ...draft.command],
    });
  }

  const collected = await collectReviewDiff({ gitRunner: git, cwd, base, head: draft.head });
  const artifact: ReviewArtifact = buildReviewArtifact({
    diffText: collected.diffText,
    base,
    head: draft.head,
    baseSha: collected.baseSha,
    headSha: collected.headSha,
    findings: options.annotations ?? [],
  });
  const markdown = renderReviewMarkdown(artifact);
  steps.push({
    id: 'review',
    status: 'done',
    detail: `${artifact.summary.files} file(s), ${artifact.summary.hunks} hunk(s), ${artifact.summary.findings} finding(s), diff ${artifact.diffSha256.slice(0, 12)}`,
  });

  if (!postReview) {
    steps.push({ id: 'post', status: 'skipped', detail: 'review comment disabled (--no-post)' });
  } else if (apply) {
    if (number === undefined) {
      steps.push({
        id: 'post',
        status: 'skipped',
        detail: 'no pull-request number resolved; post the review with `dirgha pr review --post --pr <n>`',
      });
    } else {
      const posted = await postPullRequestComment(gh, cwd, {
        pr: number,
        body: markdown,
        dryRun: false,
        tmpDir: options.tmpDir,
      });
      steps.push({
        id: 'post',
        status: 'done',
        detail: `posted review comment to PR #${number}${posted.detail ? `: ${posted.detail}` : ''}`,
        command: ['gh', ...posted.command],
      });
    }
  } else if (number !== undefined) {
    const planned = await postPullRequestComment(gh, cwd, { pr: number, body: markdown, dryRun: true });
    steps.push({
      id: 'post',
      status: 'planned',
      detail: `would post the review comment to PR #${number}`,
      command: ['gh', ...planned.command],
    });
  } else {
    steps.push({
      id: 'post',
      status: 'planned',
      detail: 'would post the review comment once the pull request exists',
      command: ['gh', 'pr', 'comment', '<pr>', '--body-file', '<body.md>'],
    });
  }

  return {
    dryRun: !apply,
    branch: draft.head,
    base: draft.base,
    draft,
    pullRequest: { number, url, created, existing: existing !== null },
    review: {
      files: artifact.summary.files,
      hunks: artifact.summary.hunks,
      findings: artifact.summary.findings,
      diffSha256: artifact.diffSha256,
      markdown,
    },
    steps,
  };
}

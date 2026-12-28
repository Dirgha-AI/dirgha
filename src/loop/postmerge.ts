/**
 * loop/postmerge.ts — Tier 2: turn a failed post-merge heavy run into a P0
 * ticket in the native tracker / board.jsonl, ready for a fix-or-revert
 * worker.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { TicketSource } from './board.js';
import type { GhRunner } from './merge.js';
import { DEFAULT_LABELS, type LoopTicket } from './types.js';

export interface HeavyRun {
  databaseId: number;
  headSha: string;
  conclusion: string;
  createdAt: string;
  updatedAt: string;
  displayTitle?: string;
  workflowName?: string;
  url?: string;
}

export interface PostMergeRegression {
  run: HeavyRun;
  logTail: string;
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

export async function listHeavyRuns(
  gh: GhRunner,
  cwd: string,
  workflow = 'ci-heavy.yml',
  limit = 10,
): Promise<HeavyRun[]> {
  const result = await gh(
    [
      'run',
      'list',
      '--workflow',
      workflow,
      '--branch',
      'main',
      '--limit',
      String(limit),
      '--json',
      'databaseId,headSha,conclusion,createdAt,updatedAt,displayTitle,workflowName,url',
    ],
    { cwd },
  );
  if (result.exitCode !== 0) {
    throw new Error(`gh run list failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim()}`);
  }
  return JSON.parse(result.stdout) as HeavyRun[];
}

export interface CollectRegressionsOptions {
  workflow?: string;
  limit?: number;
  logTailChars?: number;
}

export async function collectRegressions(
  gh: GhRunner,
  cwd: string,
  options: CollectRegressionsOptions = {},
): Promise<PostMergeRegression[]> {
  const runs = await listHeavyRuns(gh, cwd, options.workflow ?? 'ci-heavy.yml', options.limit ?? 10);
  const failed = runs.filter((run) => FAILED_CONCLUSIONS.has((run.conclusion ?? '').toLowerCase()));
  const out: PostMergeRegression[] = [];
  for (const run of failed) {
    const log = await gh(['run', 'view', String(run.databaseId), '--log-failed'], { cwd });
    const text = (log.stdout || log.stderr || '').trim();
    out.push({ run, logTail: text.slice(-(options.logTailChars ?? 2000)) });
  }
  return out;
}

export function regressionTicketTitle(run: HeavyRun): string {
  const workflow = run.workflowName ?? 'ci-heavy';
  return `P0 post-merge regression: ${workflow} failed on ${run.headSha.slice(0, 8)}`;
}

export function regressionTicketDescription(regression: PostMergeRegression): string {
  const { run, logTail } = regression;
  return [
    'Post-merge heavy verification failed on `main`.',
    '',
    `- Commit: \`${run.headSha}\``,
    `- Run: ${run.url ?? `id ${run.databaseId}`} (id ${run.databaseId})`,
    `- Conclusion: ${run.conclusion}`,
    `- Finished: ${run.updatedAt}`,
    '',
    '## Log tail',
    '',
    '```text',
    logTail || '(no failed log captured)',
    '```',
    '',
    '## Scope',
    '- **',
    '',
    '## Revert',
    `Revert commit: ${run.headSha}`,
  ].join('\n');
}

export interface FileRegressionsOptions {
  source: TicketSource;
  regressions: readonly PostMergeRegression[];
  /** Skip filing when an open ticket already mentions the commit SHA. */
  dedupe?: boolean;
}

export interface FileRegressionsResult {
  created: LoopTicket[];
  skipped: Array<{ sha: string; reason: string }>;
}

export async function fileRegressionTickets(options: FileRegressionsOptions): Promise<FileRegressionsResult> {
  const created: LoopTicket[] = [];
  const skipped: Array<{ sha: string; reason: string }> = [];
  const existing = options.dedupe === false ? [] : await options.source.listOpen();
  const seen = new Set<string>();
  for (const regression of options.regressions) {
    const sha = regression.run.headSha;
    if (seen.has(sha)) {
      skipped.push({ sha, reason: 'duplicate in this batch' });
      continue;
    }
    seen.add(sha);
    if (existing.some((ticket) => `${ticket.title}\n${ticket.description}`.includes(sha))) {
      skipped.push({ sha, reason: 'open ticket already mentions this commit' });
      continue;
    }
    const ticket = await options.source.create({
      title: regressionTicketTitle(regression.run),
      description: regressionTicketDescription(regression),
      labels: [
        DEFAULT_LABELS.p0,
        DEFAULT_LABELS.postMergeRegression,
        'revert',
        DEFAULT_LABELS.autoMerge,
      ],
      priority: 1,
    });
    created.push(ticket);
  }
  return { created, skipped };
}

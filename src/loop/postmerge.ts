/**
 * loop/postmerge.ts — Tier 2: surface failed or incomplete post-merge heavy
 * runs in the native tracker / board.jsonl. Failures are ready for a
 * fix-or-revert worker; cancelled runs require exact-SHA verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { TicketSource } from './board.js';
import type { GhRunner } from './merge.js';
import { DEFAULT_LABELS, type LoopTicket } from './types.js';

export interface HeavyRun {
  databaseId: number;
  headSha: string;
  conclusion: string | null;
  createdAt: string;
  updatedAt: string;
  displayTitle?: string;
  workflowName?: string;
  url?: string;
  /** Set when completed job metadata contains no failed job, or when the
   * metadata query fails. Unverifiable failures never produce revert tickets. */
  verificationReason?: string;
}

export interface PostMergeRegression {
  run: HeavyRun;
  logTail: string;
  /** Per-run diagnostics; a query failure must not abort other intake. */
  logError?: string;
  jobError?: string;
}

interface HeavyJob {
  conclusion?: string | null;
}

/** Inspect aggregate failures separately from run conclusions: GitHub may
 * report `failure` for a run whose cancelled jobs are the only red signal. */
async function classifyFailureJobs(
  gh: GhRunner,
  cwd: string,
  run: HeavyRun,
): Promise<Pick<PostMergeRegression, 'jobError'>> {
  const command = `gh run view ${run.databaseId} --json jobs`;
  const unverifiable = (jobError: string): Pick<PostMergeRegression, 'jobError'> => {
    // Failure to obtain this evidence is itself incomplete verification: it
    // must never select a fix-or-revert ticket without a known failed job.
    run.verificationReason = 'job metadata could not be inspected; no failed job establishes a regression; verification is incomplete';
    return { jobError };
  };
  let result;
  try {
    result = await gh(['run', 'view', String(run.databaseId), '--json', 'jobs'], { cwd });
  } catch (error) {
    return unverifiable(`${command} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (result.exitCode !== 0) {
    return unverifiable(`${command} failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim() || 'no diagnostics returned'}`);
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { jobs?: unknown }).jobs)) {
      throw new Error('response does not contain a jobs array');
    }
    const jobs = (parsed as { jobs: unknown[] }).jobs;
    const counts = new Map<string, number>();
    for (const job of jobs) {
      if (typeof job !== 'object' || job === null) throw new Error('job is not an object');
      const conclusion = (job as HeavyJob).conclusion;
      if (conclusion !== undefined && conclusion !== null && typeof conclusion !== 'string') {
        throw new Error('job conclusion is not a string');
      }
      const normalized = (conclusion ?? 'not reported').toLowerCase();
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
    if ((counts.get('failure') ?? 0) > 0) return {};
    const summary = [...counts].map(([conclusion, count]) => `${count} ${conclusion}`).join(', ');
    run.verificationReason = jobs.length === 0
      ? 'completed without any reported jobs; no failed job establishes a regression'
      : `completed with no failed job (${summary}); verification is incomplete`;
    return {};
  } catch (error) {
    return unverifiable(`${command} returned invalid job metadata: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const INCOMPLETE_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure']);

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
  const incomplete = runs.filter((run) => INCOMPLETE_CONCLUSIONS.has((run.conclusion ?? '').toLowerCase()));
  const out: PostMergeRegression[] = [];
  for (const run of incomplete) {
    const jobDiagnostic = (run.conclusion ?? '').toLowerCase() === 'failure'
      ? await classifyFailureJobs(gh, cwd, run)
      : {};
    let logError: string | undefined;
    let text = '';
    try {
      const log = await gh(['run', 'view', String(run.databaseId), '--log-failed'], { cwd });
      text = (log.stdout || log.stderr || '').trim();
      if (log.exitCode !== 0) {
        // A path/permission error can itself contain "no failed jobs": only
        // the command's exit status determines whether log retrieval failed.
        const diagnostics = [log.stderr.trim(), log.stdout.trim()].filter(Boolean).join('\n');
        logError = `gh run view ${run.databaseId} --log-failed failed (exit ${log.exitCode}): ${diagnostics || 'no diagnostics returned'}`;
      }
    } catch (error) {
      logError = `gh run view ${run.databaseId} --log-failed failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    out.push({ run, logTail: text.slice(-(options.logTailChars ?? 2000)), ...jobDiagnostic, ...(logError ? { logError } : {}) });
  }
  return out;
}

function requiresVerification(run: HeavyRun): boolean {
  return (run.conclusion ?? '').toLowerCase() !== 'failure' || run.verificationReason !== undefined;
}

export function regressionTicketTitle(run: HeavyRun): string {
  const workflow = run.workflowName ?? 'ci-heavy';
  const incompleteVerification = requiresVerification(run);
  return incompleteVerification
    ? `P0 post-merge verification incomplete: ${workflow} on ${run.headSha.slice(0, 8)}`
    : `P0 post-merge regression: ${workflow} failed on ${run.headSha.slice(0, 8)}`;
}

export function regressionTicketDescription(regression: PostMergeRegression): string {
  const { run, logTail } = regression;
  const incompleteVerification = requiresVerification(run);
  return [
    incompleteVerification
      ? 'Post-merge heavy verification did not complete for `main`.'
      : 'Post-merge heavy verification failed on `main`.',
    '',
    '- Exact-SHA verification is required before this commit can be called green; later green runs do not establish its result.',
    `- Commit: \`${run.headSha}\``,
    `- Run: ${run.url ?? `id ${run.databaseId}`} (id ${run.databaseId})`,
    `- Conclusion: ${run.conclusion ?? 'not reported'}`,
    `- Finished: ${run.updatedAt}`,
    ...(run.verificationReason ? [`- Job evidence: ${run.verificationReason}.`] : []),
    '',
    ...(regression.logError || regression.jobError
      ? [
          '## CI evidence warnings',
          '',
          incompleteVerification
            ? 'Without failed-job evidence, the run requires verification rather than a revert.'
            : 'A failed job establishes a regression, but some CI evidence could not be collected; inspect these diagnostics before reverting.',
          '```text',
          ...[regression.logError, regression.jobError].filter((error): error is string => Boolean(error)),
          '```',
          '',
        ]
      : []),
    '## Log tail',
    '',
    '```text',
    logTail || '(no failed log captured)',
    '```',
    '',
    '## Scope',
    '- **',
    '',
    incompleteVerification ? '## Required verification' : '## Revert',
    incompleteVerification
      ? `Complete exact-SHA post-merge CI for ${run.headSha} before deciding whether a fix or revert is required.`
      : `Revert commit: ${run.headSha}`,
  ].join('\n');
}

export interface FileRegressionsOptions {
  source: TicketSource;
  regressions: readonly PostMergeRegression[];
  /** Preserve duplicates within a failure/verification class, but allow a
   * cancelled commit to file a regression ticket when its rerun fails. */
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
    const incompleteVerification = requiresVerification(regression.run);
    const dedupeKey = `${sha}:${incompleteVerification ? 'verification' : 'regression'}`;
    if (seen.has(dedupeKey)) {
      skipped.push({ sha, reason: 'duplicate in this batch for this verification class' });
      continue;
    }
    seen.add(dedupeKey);
    const existingSameClass = existing.some((ticket) => {
      if (!`${ticket.title}\n${ticket.description}`.includes(sha)) return false;
      const hasVerificationLabel = ticket.labels.includes(DEFAULT_LABELS.postMergeVerificationIncomplete);
      const hasRegressionLabel = ticket.labels.includes(DEFAULT_LABELS.postMergeRegression);
      // Explicit metadata takes precedence. Log tails are arbitrary CI output
      // and must never change the ticket's verification/regression class.
      const incomplete = hasVerificationLabel !== hasRegressionLabel
        ? hasVerificationLabel
        : ticket.title.toLowerCase().includes('post-merge verification incomplete:');
      return incomplete === incompleteVerification;
    });
    if (existingSameClass) {
      skipped.push({ sha, reason: 'open ticket already mentions this commit' });
      continue;
    }
    const ticket = await options.source.create({
      title: regressionTicketTitle(regression.run),
      description: regressionTicketDescription(regression),
      labels: [
        DEFAULT_LABELS.p0,
        ...(incompleteVerification
          ? [
              DEFAULT_LABELS.postMergeVerificationIncomplete,
              DEFAULT_LABELS.exactShaRerun,
              DEFAULT_LABELS.needsHuman,
            ]
          : [DEFAULT_LABELS.postMergeRegression, 'revert', DEFAULT_LABELS.autoMerge]),
      ],
      priority: 1,
    });
    created.push(ticket);
  }
  return { created, skipped };
}

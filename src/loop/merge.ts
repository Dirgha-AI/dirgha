/**
 * loop/merge.ts — auto-merge eligibility and the GitHub-native merge calls.
 *
 * The decision is pure: labels, draft state, mergeability, required checks
 * and the `river-review` commit status are inputs. The commands are thin
 * wrappers over `gh` through the injectable runner so tests never touch the
 * network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CommandResult, CommandRunner } from '../git/runner.js';
import {
  DEFAULT_LABELS,
  DEFAULT_REQUIRED_CHECKS,
  DEFAULT_REVIEW_CONTEXT,
  type MergeDecision,
  type PrCheckState,
  type PrState,
} from './types.js';

export interface AutoMergeOptions {
  requiredChecks?: readonly string[];
  reviewContext?: string;
  /** Deterministic review guard verdict; false blocks the merge. */
  guardOk?: boolean;
  founderGate?: boolean;
}

export function evaluateAutoMerge(state: PrState, options: AutoMergeOptions = {}): MergeDecision {
  const reasons: string[] = [];
  const actions: string[] = [];
  const labels = state.labels.map((label) => label.toLowerCase());
  if (state.isDraft) reasons.push('pull request is a draft');
  if (labels.includes(DEFAULT_LABELS.founderGate) || options.founderGate) {
    reasons.push('founder-gate: requires Salik approval');
  }
  if (labels.includes(DEFAULT_LABELS.needsHuman)) reasons.push('needs-human label present');
  if (!labels.includes(DEFAULT_LABELS.autoMerge)) reasons.push('auto-merge label missing');
  if (state.mergeable !== 'MERGEABLE') reasons.push(`mergeable state is ${state.mergeable}`);

  const required = options.requiredChecks ?? DEFAULT_REQUIRED_CHECKS;
  const byName = new Map(state.checks.map((check) => [check.name, check]));
  for (const name of required) {
    const check = byName.get(name);
    if (!check) {
      reasons.push(`required check missing: ${name}`);
      continue;
    }
    if (check.status !== 'completed' || (check.conclusion ?? '').toLowerCase() !== 'success') {
      reasons.push(`required check not green: ${name}=${check.status}/${check.conclusion ?? 'none'}`);
    }
  }

  const reviewContext = options.reviewContext ?? DEFAULT_REVIEW_CONTEXT;
  const reviewOk =
    state.reviewStatus?.state === 'success' &&
    Boolean(state.reviewStatus.creator) &&
    Boolean(state.author) &&
    state.reviewStatus.creator !== state.author;
  if (!reviewOk) {
    reasons.push(
      state.reviewStatus?.state === 'success'
        ? `review status ${reviewContext} must be set by a reviewer other than the pull request author`
        : `review status ${reviewContext} is not success`,
    );
  }
  if (options.guardOk === false) reasons.push('review guard failed');

  const eligible = reasons.length === 0;
  if (eligible) actions.push('gh pr merge --auto --squash --delete-branch');
  return { eligible, reasons, actions };
}

export type GhRunner = (args: string[], options: { cwd: string }) => Promise<CommandResult>;

export function createGhRunner(runner: CommandRunner, cwd: string): GhRunner {
  return (args, options) => runner('gh', args, { cwd: options.cwd ?? cwd });
}

interface GhPrViewRaw {
  number?: number;
  url?: string;
  title?: string;
  headRefOid?: string;
  labels?: Array<{ name?: string } | string>;
  isDraft?: boolean;
  mergeable?: string;
  state?: string;
  mergedAt?: string | null;
  author?: { login?: string } | null;
  statusCheckRollup?: Array<Record<string, unknown>>;
}

export function parsePrState(raw: GhPrViewRaw): PrState {
  const checks: PrCheckState[] = [];
  let reviewStatus: PrState['reviewStatus'] = null;
  for (const entry of raw.statusCheckRollup ?? []) {
    if (typeof entry.context === 'string') {
      const state = typeof entry.state === 'string' ? entry.state.toLowerCase() : '';
      if (entry.context === DEFAULT_REVIEW_CONTEXT) {
        const creator = (entry.creator as { login?: string } | undefined)?.login ?? null;
        reviewStatus = { context: entry.context, state, creator };
      } else {
        checks.push({
          name: entry.context,
          status: 'completed',
          conclusion: state === 'success' ? 'success' : state || null,
        });
      }
      continue;
    }
    if (typeof entry.name === 'string') {
      checks.push({
        name: entry.name,
        status: typeof entry.status === 'string' ? entry.status.toLowerCase() : 'completed',
        conclusion: typeof entry.conclusion === 'string' ? entry.conclusion.toLowerCase() : null,
      });
    }
  }
  const labels = (raw.labels ?? [])
    .map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
    .filter(Boolean);
  return {
    number: raw.number ?? 0,
    ...(raw.url ? { url: raw.url } : {}),
    ...(raw.title ? { title: raw.title } : {}),
    headSha: raw.headRefOid ?? '',
    labels,
    isDraft: raw.isDraft === true,
    mergeable: raw.mergeable ?? 'UNKNOWN',
    ...(raw.state ? { state: raw.state } : {}),
    ...(raw.mergedAt !== undefined ? { mergedAt: raw.mergedAt } : {}),
    ...(raw.author?.login ? { author: raw.author.login } : {}),
    checks,
    reviewStatus,
  };
}

/**
 * The login that set the river-review status on a commit, from the REST
 * statuses API.
 *
 * `gh pr view --json statusCheckRollup` does not request the StatusContext
 * creator, so the rollup cannot answer who approved the head. The REST
 * statuses endpoint does carry `creator.login`; the newest river-review entry
 * wins. Returns null on any failure so the caller fails closed.
 */
export async function fetchReviewCreator(
  gh: GhRunner,
  cwd: string,
  repo: string,
  sha: string,
  context: string = DEFAULT_REVIEW_CONTEXT,
): Promise<string | null> {
  const result = await gh(['api', `repos/${repo}/commits/${sha}/status`], { cwd });
  if (result.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as {
      statuses?: Array<{ context?: string; creator?: { login?: string } | null; updated_at?: string; created_at?: string }>;
    };
    const matches = (parsed.statuses ?? [])
      .filter((entry) => entry.context === context)
      .sort((a, b) => String(b.updated_at ?? b.created_at ?? '').localeCompare(String(a.updated_at ?? a.created_at ?? '')));
    return matches[0]?.creator?.login ?? null;
  } catch {
    return null;
  }
}

export async function fetchPrState(gh: GhRunner, cwd: string, pr: number): Promise<PrState> {
  const result = await gh(
    [
      'pr',
      'view',
      String(pr),
      '--json',
      'number,url,title,headRefOid,labels,isDraft,mergeable,state,mergedAt,author,statusCheckRollup',
    ],
    { cwd },
  );
  if (result.exitCode !== 0) {
    throw new Error(`gh pr view ${pr} failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim()}`);
  }
  const state = parsePrState(JSON.parse(result.stdout) as GhPrViewRaw);
  if (state.reviewStatus && state.url) {
    const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//.exec(state.url);
    if (match?.[1]) {
      state.reviewStatus.creator = await fetchReviewCreator(gh, cwd, match[1], state.headSha);
    }
  }
  return state;
}

export interface MergeCommandOptions {
  pr: number;
  sha?: string;
  auto?: boolean;
  deleteBranch?: boolean;
}

export function mergeCommandArgs(options: MergeCommandOptions): string[] {
  const args = ['pr', 'merge', String(options.pr)];
  if (options.auto) args.push('--auto');
  args.push('--squash');
  if (options.deleteBranch !== false) args.push('--delete-branch');
  if (!options.auto && options.sha) args.push('--match-head-commit', options.sha);
  return args;
}

export async function mergePullRequest(
  gh: GhRunner,
  cwd: string,
  options: MergeCommandOptions,
): Promise<CommandResult> {
  return gh(mergeCommandArgs(options), { cwd });
}

export async function updatePrBranch(gh: GhRunner, cwd: string, pr: number): Promise<CommandResult> {
  return gh(['pr', 'update-branch', String(pr)], { cwd });
}

export interface CommitStatusInput {
  repo: string;
  sha: string;
  context?: string;
  state: 'success' | 'failure' | 'pending' | 'error';
  description?: string;
  targetUrl?: string;
}

export function commitStatusArgs(input: CommitStatusInput): string[] {
  const args = [
    'api',
    `repos/${input.repo}/statuses/${input.sha}`,
    '-f',
    `state=${input.state}`,
    '-f',
    `context=${input.context ?? DEFAULT_REVIEW_CONTEXT}`,
  ];
  if (input.description) args.push('-f', `description=${input.description.slice(0, 140)}`);
  if (input.targetUrl) args.push('-f', `target_url=${input.targetUrl}`);
  return args;
}

export async function setCommitStatus(
  gh: GhRunner,
  cwd: string,
  input: CommitStatusInput,
): Promise<CommandResult> {
  return gh(commitStatusArgs(input), { cwd });
}

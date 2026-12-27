/**
 * pr/forge.ts — pull-request metadata through an injectable forge CLI.
 *
 * The default runner invokes `gh` argv arrays without a shell; tests inject a
 * fake `GhRunner` or use `parsePullRequestRecords` on fixture JSON.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execCommandRunner, outputLines, type CommandResult } from '../git/runner.js';
import { StackModelError, type StackPullRequest } from './types.js';

export type GhRunner = (args: string[], options: { cwd: string }) => Promise<CommandResult>;

export const defaultGhRunner: GhRunner = (args, { cwd }) =>
  execCommandRunner('gh', args, { cwd });

const PR_FIELDS = 'number,title,headRefName,baseRefName,state,isDraft,url';

/** Parse either stack records (`branch`/`base`) or forge JSON records. */
export function parsePullRequestRecords(raw: unknown): StackPullRequest[] {
  if (!Array.isArray(raw)) {
    throw new StackModelError('Pull-request metadata must be a JSON array.');
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new StackModelError(`Pull-request record ${index} is not an object.`);
    }
    const record = entry as Record<string, unknown>;
    const branch = record.branch ?? record.headRefName;
    const base = record.base ?? record.baseRefName;
    const stateRaw = record.state;
    const state =
      typeof stateRaw === 'string'
        ? (stateRaw.trim().toLowerCase() as StackPullRequest['state'])
        : undefined;
    return {
      branch: typeof branch === 'string' ? branch : '',
      base: typeof base === 'string' ? base : '',
      number: typeof record.number === 'number' ? record.number : undefined,
      title: typeof record.title === 'string' ? record.title : undefined,
      state,
      url: typeof record.url === 'string' ? record.url : undefined,
    };
  });
}

/** Fetch all PRs (open/merged/closed) via `gh pr list --json ...`. */
export async function fetchPullRequests(
  gh: GhRunner,
  cwd: string,
  options: { limit?: number; state?: string } = {},
): Promise<StackPullRequest[]> {
  const args = [
    'pr',
    'list',
    '--state',
    options.state ?? 'all',
    '--limit',
    String(options.limit ?? 200),
    '--json',
    PR_FIELDS,
  ];
  const result = await gh(args, { cwd });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new StackModelError(
      `Could not list pull requests with the forge CLI (exit ${result.exitCode})${detail ? `: ${detail}` : ''}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new StackModelError(
      `Forge CLI returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // `isDraft` marks a PR as draft; parsePullRequestRecords reads `state`.
  if (Array.isArray(parsed)) {
    const withDraft = parsed.map((entry) => {
      if (entry && typeof entry === 'object' && (entry as Record<string, unknown>).isDraft === true) {
        return { ...(entry as Record<string, unknown>), state: 'draft' };
      }
      return entry;
    });
    return parsePullRequestRecords(withDraft);
  }
  return parsePullRequestRecords(parsed);
}

/** Guard used by tests/tools that want to ensure a forge call has output. */
export function forgeLines(result: CommandResult): string[] {
  return outputLines(result.stdout);
}

export interface PullRequestRef {
  number: number;
  url?: string;
}

/** Find the open pull request whose head is `branch`, or null when none exists. */
export async function findPullRequestForBranch(
  gh: GhRunner,
  cwd: string,
  branch: string,
): Promise<PullRequestRef | null> {
  const result = await gh(
    ['pr', 'list', '--head', branch, '--state', 'open', '--limit', '1', '--json', 'number,url'],
    { cwd },
  );
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new StackModelError(
      `Could not look up pull requests for '${branch}' (exit ${result.exitCode})${detail ? `: ${detail}` : ''}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new StackModelError(
      `Forge CLI returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const first = parsed[0];
  if (!first || typeof first !== 'object') return null;
  const record = first as Record<string, unknown>;
  if (typeof record.number !== 'number' || !Number.isInteger(record.number)) return null;
  return {
    number: record.number,
    url: typeof record.url === 'string' ? record.url : undefined,
  };
}

/** Resolve the pull-request number: explicit flag first, else `gh pr view` on the current branch. */
export async function resolvePullRequestNumber(
  gh: GhRunner,
  cwd: string,
  explicit?: number,
): Promise<number> {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit < 1) {
      throw new StackModelError('--pr must be a positive integer.');
    }
    return explicit;
  }
  const result = await gh(['pr', 'view', '--json', 'number'], { cwd });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new StackModelError(
      `No pull request found for the current branch; pass --pr <number>${detail ? ` (${detail})` : ''}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new StackModelError(
      `Forge CLI returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const number = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).number : undefined;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
    throw new StackModelError('Forge CLI did not return a pull-request number; pass --pr <number>.');
  }
  return number;
}

export interface PostCommentResult {
  posted: boolean;
  dryRun: boolean;
  pr: number;
  command: string[];
  detail?: string;
}

/**
 * Post a Markdown body as a pull-request comment. Dry run by default: the
 * forge CLI is not called and the argv that would run is returned.
 */
export async function postPullRequestComment(
  gh: GhRunner,
  cwd: string,
  options: { pr: number; body: string; dryRun?: boolean; tmpDir?: string },
): Promise<PostCommentResult> {
  if (!Number.isInteger(options.pr) || options.pr < 1) {
    throw new StackModelError('A pull-request number is required to post a review comment.');
  }
  if (typeof options.body !== 'string' || options.body.trim() === '') {
    throw new StackModelError('Review comment body is empty.');
  }
  const dryRun = options.dryRun ?? true;
  if (dryRun) {
    return {
      posted: false,
      dryRun: true,
      pr: options.pr,
      command: ['pr', 'comment', String(options.pr), '--body-file', '<body.md>'],
    };
  }
  const dir = await mkdtemp(join(options.tmpDir ?? tmpdir(), 'dirgha-pr-comment-'));
  const file = join(dir, 'review.md');
  try {
    await writeFile(file, options.body.endsWith('\n') ? options.body : `${options.body}\n`, 'utf8');
    const command = ['pr', 'comment', String(options.pr), '--body-file', file];
    const result = await gh(command, { cwd });
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new StackModelError(
        `Could not post the review comment to PR #${options.pr} (exit ${result.exitCode})${detail ? `: ${detail}` : ''}.`,
      );
    }
    return {
      posted: true,
      dryRun: false,
      pr: options.pr,
      command: ['pr', 'comment', String(options.pr), '--body-file', '<body.md>'],
      detail: result.stdout.trim(),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

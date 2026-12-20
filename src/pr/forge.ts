/**
 * pr/forge.ts — pull-request metadata through an injectable forge CLI.
 *
 * The default runner invokes `gh` argv arrays without a shell; tests inject a
 * fake `GhRunner` or use `parsePullRequestRecords` on fixture JSON.
 */

import { execCommandRunner, outputLines, type CommandResult, type CommandRunner } from '../git/runner.js';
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

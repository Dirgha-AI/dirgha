/**
 * pr/issue.ts — draft a branch and pull-request body from an issue.
 *
 * Reads an issue (via `gh issue view` or a saved JSON file), derives a
 * branch name and a reviewable PR title/body with `Closes #<n>`, and can
 * create the branch locally. Dry run by default: nothing is created until
 * `--apply`; the PR itself is opened separately with `dirgha pr open`.
 */

import type { CommandResult } from '../git/runner.js';

export type IssueGhRunner = (args: string[], options: { cwd: string }) => Promise<CommandResult>;
export type IssueGitRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<CommandResult>;

export interface IssueDetails {
  number: number;
  title: string;
  body: string;
  labels: string[];
  url?: string;
  author?: string;
  state?: string;
}

export class IssueDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssueDraftError';
  }
}

const ISSUE_FIELDS = 'number,title,body,labels,url,author,state';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Validate `gh issue view --json` output (or a saved issue file). */
export function parseIssueDetails(raw: unknown): IssueDetails {
  const record = asRecord(raw);
  if (!record) throw new IssueDraftError('Issue data must be a JSON object.');
  const number = typeof record.number === 'number' ? record.number : Number.NaN;
  if (!Number.isInteger(number) || number < 1) {
    throw new IssueDraftError('Issue requires a positive integer number.');
  }
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  if (!title) throw new IssueDraftError(`Issue #${number} has no title.`);
  const body = typeof record.body === 'string' ? record.body.trim() : '';
  const labels: string[] = [];
  if (Array.isArray(record.labels)) {
    for (const label of record.labels) {
      if (typeof label === 'string' && label.trim()) {
        labels.push(label.trim());
        continue;
      }
      const entry = asRecord(label);
      const name = entry && typeof entry.name === 'string' ? entry.name.trim() : '';
      if (name) labels.push(name);
    }
  }
  const authorRecord = asRecord(record.author);
  const author =
    typeof record.author === 'string'
      ? record.author.trim()
      : authorRecord && typeof authorRecord.login === 'string'
        ? authorRecord.login.trim()
        : undefined;
  const url = typeof record.url === 'string' && record.url.trim() ? record.url.trim() : undefined;
  const state =
    typeof record.state === 'string' && record.state.trim() ? record.state.trim() : undefined;
  return {
    number,
    title,
    body,
    labels,
    ...(url ? { url } : {}),
    ...(author ? { author } : {}),
    ...(state ? { state } : {}),
  };
}

/** Fetch one issue through `gh issue view`. */
export async function fetchIssue(
  runner: IssueGhRunner,
  cwd: string,
  number: number,
): Promise<IssueDetails> {
  if (!Number.isInteger(number) || number < 1) {
    throw new IssueDraftError('Issue number must be a positive integer.');
  }
  const result = await runner(['issue', 'view', String(number), '--json', ISSUE_FIELDS], { cwd });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    throw new IssueDraftError(`gh issue view ${number} failed: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    throw new IssueDraftError(`gh issue view ${number} returned invalid JSON.`);
  }
  return parseIssueDetails(parsed);
}

/** Lowercase slug for a branch name: letters, digits and single dashes. */
export function slugifyTitle(title: string, maxLength = 40): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return 'issue';
  if (slug.length <= maxLength) return slug;
  const trimmed = slug.slice(0, maxLength).replace(/-+$/g, '');
  return trimmed || 'issue';
}

/** `issue/<number>-<slug>` branch name. */
export function draftBranchName(issue: IssueDetails, maxSlugLength = 40): string {
  return `issue/${issue.number}-${slugifyTitle(issue.title, maxSlugLength)}`;
}

export interface IssuePrDraft {
  branch: string;
  base: string;
  title: string;
  body: string;
  commitMessage: string;
  /** Commands to run after the branch exists. */
  nextSteps: string[];
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

/** Draft the branch name, PR title/body and next-step commands for an issue. */
export function draftIssuePr(
  issue: IssueDetails,
  opts: { base?: string; branch?: string; maxBodyChars?: number } = {},
): IssuePrDraft {
  const base = opts.base?.trim() || 'main';
  const branch = opts.branch?.trim() || draftBranchName(issue);
  if (
    !/^[A-Za-z0-9._/-]+$/.test(branch) ||
    branch.startsWith('-') ||
    branch.endsWith('/') ||
    branch.includes('..')
  ) {
    throw new IssueDraftError(`Invalid branch name '${branch}'.`);
  }
  const title = truncate(issue.title, 120);
  const maxBody = opts.maxBodyChars ?? 4000;
  const lines: string[] = ['## Summary', '', `Fixes issue #${issue.number}: ${title}`, ''];
  if (issue.body) {
    lines.push('### Issue context', '', truncate(issue.body, maxBody), '');
  }
  if (issue.labels.length > 0) {
    lines.push(`Labels: ${issue.labels.join(', ')}`, '');
  }
  if (issue.url) lines.push(`Issue: ${issue.url}`, '');
  lines.push(`Closes #${issue.number}`);
  const body = `${lines.join('\n')}\n`;
  const commitMessage = `${title} (#${issue.number})`;
  const nextSteps = [
    `# implement the change, then: git add -A && git commit -m ${JSON.stringify(commitMessage)}`,
    `dirgha pr open --base=${base} --apply`,
    `dirgha pr review --base=${base} --security --post`,
  ];
  return { branch, base, title, body, commitMessage, nextSteps };
}

/** Create the branch locally (`git switch -c`). Fails closed if it exists. */
export async function createIssueBranch(
  runner: IssueGitRunner,
  cwd: string,
  branch: string,
): Promise<{ created: boolean; detail: string }> {
  const exists = await runner(
    'git',
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
    { cwd },
  );
  if (exists.exitCode === 0) {
    throw new IssueDraftError(
      `Branch '${branch}' already exists; pass --branch=<name> to pick another.`,
    );
  }
  const result = await runner('git', ['switch', '-c', branch], { cwd });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    throw new IssueDraftError(`git switch -c ${branch} failed: ${detail}`);
  }
  return { created: true, detail: `Switched to a new branch '${branch}'` };
}

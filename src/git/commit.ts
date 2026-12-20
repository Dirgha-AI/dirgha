/**
 * git/commit.ts — staged-change summary and signed-off commit messages.
 *
 * The commit helper never guesses at the repository: it reads what is
 * actually staged (`git diff --cached`), renders a deterministic message
 * with a `Signed-off-by` trailer, and only then runs `git commit`. The
 * message is passed as one argv element, never through a shell.
 */

import { assertOk, type CommandRunner } from './runner.js';

export type CommitKind = 'feat' | 'fix' | 'docs' | 'test' | 'refactor' | 'chore' | 'perf';

export interface StagedFile {
  /** Raw porcelain status, e.g. `M`, `A`, `D`, `R100`. */
  status: string;
  path: string;
  /** Previous path for renames/copies. */
  from?: string;
}

export interface StagedSummary {
  files: StagedFile[];
  insertions: number;
  deletions: number;
  binaryFiles: number;
}

function parseNameStatus(stdout: string): StagedFile[] {
  const tokens = stdout.split('\0');
  const files: StagedFile[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const first = status[0];
    if (first === 'R' || first === 'C') {
      const from = tokens[i + 1];
      const path = tokens[i + 2];
      i += 2;
      if (path) files.push({ status, path, from });
    } else {
      const path = tokens[i + 1];
      i += 1;
      if (path) files.push({ status, path });
    }
  }
  return files;
}

function parseNumstat(stdout: string): { insertions: number; deletions: number; binaryFiles: number } {
  let insertions = 0;
  let deletions = 0;
  let binaryFiles = 0;
  const chunks = stdout.split('\0');
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    if (!chunk) continue;
    const [added, removed, path] = chunk.split('\t');
    // Renames put an empty path field and the two paths in following chunks.
    if (path === '') i += 2;
    if (added === '-' || removed === '-') {
      binaryFiles += 1;
      continue;
    }
    insertions += Number.parseInt(added, 10) || 0;
    deletions += Number.parseInt(removed, 10) || 0;
  }
  return { insertions, deletions, binaryFiles };
}

/** Read the staged diff without touching the index. */
export async function summarizeStagedChanges(
  runner: CommandRunner,
  cwd: string,
): Promise<StagedSummary> {
  const nameStatus = assertOk(
    await runner('git', ['diff', '--cached', '--name-status', '-z'], { cwd }),
    'git diff --cached --name-status',
  );
  const numstat = assertOk(
    await runner('git', ['diff', '--cached', '--numstat', '-z'], { cwd }),
    'git diff --cached --numstat',
  );
  const files = parseNameStatus(nameStatus.stdout);
  const { insertions, deletions, binaryFiles } = parseNumstat(numstat.stdout);
  return { files, insertions, deletions, binaryFiles };
}

export interface CommitIdentity {
  name: string;
  email: string;
}

export interface CommitMessageInput {
  summary: StagedSummary;
  identity: CommitIdentity;
  subject?: string;
  body?: string;
  kind?: CommitKind;
  scope?: string;
  /** Extra trailers after Signed-off-by (e.g. `Refs: #12`). */
  trailers?: string[];
}

/** `Signed-off-by: Name <email>` for the given identity. */
export function formatSignoff(identity: CommitIdentity): string {
  const name = identity.name.trim();
  const email = identity.email.trim();
  if (!name || !email) throw new Error('A commit identity needs both a name and an email.');
  return `Signed-off-by: ${name} <${email}>`;
}

function inferKind(summary: StagedSummary): CommitKind {
  const statuses = summary.files.map((file) => file.status[0]);
  if (statuses.length > 0 && statuses.every((status) => status === 'A')) return 'feat';
  if (statuses.includes('R') || statuses.includes('C')) return 'refactor';
  if (statuses.includes('D') && !statuses.includes('M')) return 'chore';
  if (statuses.length > 0 && statuses.every((status) => status === 'M')) return 'fix';
  return 'chore';
}

function defaultSubject(summary: StagedSummary): string {
  if (summary.files.length === 0) return 'update working tree';
  if (summary.files.length === 1) {
    const file = summary.files[0]!;
    const verb =
      file.status[0] === 'A' ? 'add' : file.status[0] === 'D' ? 'remove' : file.status[0] === 'R' ? 'rename' : 'update';
    return `${verb} ${file.path.split('/').pop() ?? file.path}`;
  }
  return `update ${summary.files.length} files`;
}

function summaryBody(summary: StagedSummary): string {
  const lines = summary.files.map((file) => {
    const label = file.from ? `${file.from} -> ${file.path}` : file.path;
    return `- ${file.status}: ${label}`;
  });
  const counts = `${summary.insertions} insertion(s), ${summary.deletions} deletion(s)`;
  const binary = summary.binaryFiles > 0 ? `, ${summary.binaryFiles} binary file(s)` : '';
  lines.push('', `${counts}${binary}.`);
  return lines.join('\n');
}

/**
 * Render a conventional-commit message with a Signed-off-by trailer.
 *
 * The subject is derived from the staged summary when not supplied; the
 * body falls back to the per-file status list. Output is deterministic for
 * the same input, so it can be asserted in tests and reviewed in a dry run.
 */
export function draftCommitMessage(input: CommitMessageInput): string {
  const kind = input.kind ?? inferKind(input.summary);
  const scope = input.scope ? `(${input.scope})` : '';
  const subject = (input.subject ?? defaultSubject(input.summary)).trim();
  if (!subject) throw new Error('Commit subject must not be empty.');
  const body = (input.body ?? summaryBody(input.summary)).trim();
  const trailers = [formatSignoff(input.identity), ...(input.trailers ?? [])];
  return [`${kind}${scope}: ${subject}`, '', body, '', ...trailers].join('\n').replace(/\n{3,}/g, '\n\n');
}

export interface CommitStagedOptions {
  /** Create a commit even when the index is empty (default false). */
  allowEmpty?: boolean;
}

export interface CommitStagedResult {
  commitSha: string;
  message: string;
}

/**
 * Commit the current index with an already-rendered message.
 *
 * The message carries its own Signed-off-by trailer, so this deliberately
 * does not pass `-s` (git would append a second trailer).
 */
export async function commitStaged(
  runner: CommandRunner,
  cwd: string,
  message: string,
  options: CommitStagedOptions = {},
): Promise<CommitStagedResult> {
  if (!message.trim()) throw new Error('Refusing to commit with an empty message.');
  const args = ['commit', '-m', message];
  if (options.allowEmpty) args.push('--allow-empty');
  assertOk(await runner('git', args, { cwd }), 'git commit');
  const head = assertOk(await runner('git', ['rev-parse', 'HEAD'], { cwd }), 'git rev-parse HEAD');
  return { commitSha: head.stdout.trim(), message };
}

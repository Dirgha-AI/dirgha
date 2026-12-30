/**
 * git/pr.ts — branch → pull-request draft, with an injectable forge runner.
 *
 * Reading the branch (commits, diffstat) uses git; opening the PR uses a
 * caller-supplied `GhRunner`. Dry run is the default: the draft and the exact
 * argv that would run are returned without invoking the forge, so a UI or a
 * test can review the title/body first.
 */

import {
  assertOk,
  execCommandRunner,
  outputLines,
  type CommandResult,
  type CommandRunner,
} from './runner.js';

/** Forge CLI runner (e.g. `gh pr create ...`). */
export type GhRunner = (args: string[], options: { cwd: string }) => Promise<CommandResult>;

export interface PullRequestDraft {
  head: string;
  base: string;
  title: string;
  body: string;
  /** One-line commit subjects, oldest first. */
  commits: string[];
  diffstat: string;
  /** argv that would be handed to the forge runner. */
  command: string[];
}

export interface DraftPullRequestOptions {
  cwd: string;
  /** Branch that will become the PR head. Default: current branch. */
  branch?: string;
  /** Target branch. Default `main`. */
  base?: string;
  title?: string;
  body?: string;
  /** Overrides the auto-generated summary bullets. */
  summary?: string;
  gitRunner?: CommandRunner;
}

/** Turn `feat/cli-git-ide-bridge` into `feat: cli git ide bridge`. */
export function titleFromBranch(branch: string): string {
  const spaced = branch.replace(/[-_/]+/g, ' ').trim();
  const conventional = /^(feat|fix|docs|test|refactor|chore|perf)\s+(.*)$/i.exec(spaced);
  if (conventional) return `${conventional[1]!.toLowerCase()}: ${conventional[2]!}`;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function buildBody(draft: {
  head: string;
  base: string;
  commits: string[];
  diffstat: string;
  summary?: string;
}): string {
  const summary = draft.summary
    ? draft.summary.trim()
    : draft.commits.map((commit) => `- ${commit}`).join('\n');
  const sections = [
    '## Summary',
    summary || '- Describe the change.',
    '',
    '## Changes',
    '',
    `\`${draft.head}\` → \`${draft.base}\``,
    '',
    '```text',
    draft.diffstat || '(no diffstat)',
    '```',
    '',
    '## Test plan',
    '',
    '- [ ] Not run yet.',
  ];
  return sections.join('\n');
}

/**
 * Collect the branch's commits and diffstat and render a reviewable draft.
 * Throws if the branch has no commits ahead of the base (nothing to open).
 */
export async function draftPullRequest(options: DraftPullRequestOptions): Promise<PullRequestDraft> {
  const git = options.gitRunner ?? execCommandRunner;
  const { cwd } = options;
  const base = options.base ?? 'main';
  const head =
    options.branch ??
    assertOk(await git('git', ['branch', '--show-current'], { cwd }), 'git branch --show-current')
      .stdout.trim();

  if (!head) throw new Error('Cannot draft a pull request from a detached HEAD; pass an explicit branch.');
  if (head === base) throw new Error(`Branch '${head}' is the base branch '${base}'; nothing to open.`);

  const commitsResult = assertOk(
    await git('git', ['log', '--format=%s', `${base}..${head}`], { cwd }),
    `git log ${base}..${head}`,
  );
  const commits = outputLines(commitsResult.stdout).reverse();
  if (commits.length === 0) {
    throw new Error(`No commits on '${head}' ahead of '${base}'.`);
  }

  const diffstatResult = assertOk(
    await git('git', ['diff', '--stat', `${base}...${head}`], { cwd }),
    `git diff --stat ${base}...${head}`,
  );
  const diffstat = diffstatResult.stdout.trim();

  const title = options.title ?? titleFromBranch(head);
  const body =
    options.body ??
    buildBody({ head, base, commits, diffstat, summary: options.summary });

  return {
    head,
    base,
    title,
    body,
    commits,
    diffstat,
    command: ['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body],
  };
}

export type SubmitPullRequestResult =
  | { dryRun: true; draft: PullRequestDraft }
  | { dryRun: false; url: string };

/**
 * Open the draft's PR. Dry run (the default) never calls the forge runner.
 */
export async function submitPullRequest(
  draft: PullRequestDraft,
  gh: GhRunner,
  options: { cwd: string; dryRun?: boolean },
): Promise<SubmitPullRequestResult> {
  if (options.dryRun ?? true) {
    return { dryRun: true, draft };
  }
  const result = assertOk(await gh(draft.command, { cwd: options.cwd }), 'gh pr create');
  return { dryRun: false, url: result.stdout.trim() };
}

export interface PushBranchResult {
  pushed: boolean;
  dryRun: boolean;
  branch: string;
  remote: string;
  command: string[];
  detail?: string;
}

/**
 * Push the branch to its remote (`git push -u <remote> <branch>`). Dry run
 * by default: the command is returned without running git. Never force-pushes.
 */
export async function pushBranch(options: {
  cwd: string;
  branch?: string;
  remote?: string;
  gitRunner?: CommandRunner;
  dryRun?: boolean;
}): Promise<PushBranchResult> {
  const git = options.gitRunner ?? execCommandRunner;
  const remote = options.remote ?? 'origin';
  const branch =
    options.branch ??
    assertOk(await git('git', ['branch', '--show-current'], { cwd: options.cwd }), 'git branch --show-current')
      .stdout.trim();
  if (!branch) throw new Error('Cannot push a detached HEAD; pass an explicit branch.');
  const command = ['push', '-u', remote, branch];
  if (options.dryRun ?? true) {
    return { pushed: false, dryRun: true, branch, remote, command };
  }
  const result = await git('git', command, { cwd: options.cwd });
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`git push failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
  }
  return {
    pushed: true,
    dryRun: false,
    branch,
    remote,
    command,
    detail: (result.stderr || result.stdout).trim(),
  };
}

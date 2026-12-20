/**
 * pr/stack.ts — derive PR stack chains from base refs and restack children.
 *
 * A PR's parent is the branch it targets (`base`). Chains are ordered
 * oldest -> newest; the oldest PR targets trunk. Restacking is dry-run by
 * default, refuses dirty worktrees when applying, and stops on the first
 * conflict after aborting the in-progress rebase so the repo is not left
 * half-rebased.
 */

import { assertOk, type CommandRunner } from '../git/runner.js';
import {
  DirtyWorktreeError,
  StackModelError,
  type PullRequestState,
  type RestackResult,
  type RestackStep,
  type StackChain,
  type StackNode,
  type StackPullRequest,
} from './types.js';

const STATE_ORDER: PullRequestState[] = ['open', 'draft', 'merged', 'closed', 'unknown'];

export function normalizePullRequestState(value: unknown, draft = false): PullRequestState {
  if (draft) return 'draft';
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.trim().toLowerCase();
  return (STATE_ORDER as string[]).includes(normalized)
    ? (normalized as PullRequestState)
    : 'unknown';
}

function cleanBranch(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StackModelError(`Pull request is missing a non-empty '${field}' branch.`);
  }
  return value.trim();
}

function normalizeInput(pr: StackPullRequest): StackPullRequest {
  return {
    ...pr,
    branch: cleanBranch(pr.branch, 'branch'),
    base: cleanBranch(pr.base, 'base'),
    state: pr.state ?? 'unknown',
  };
}

function compareNodes(a: StackPullRequest, b: StackPullRequest): number {
  const aNum = a.number ?? Number.MAX_SAFE_INTEGER;
  const bNum = b.number ?? Number.MAX_SAFE_INTEGER;
  if (aNum !== bNum) return aNum - bNum;
  return a.branch.localeCompare(b.branch);
}

/**
 * Derive stack chains from PR records. Every branch maps to at most one PR.
 * Cycles (a PR chain that never reaches trunk) fail closed with an explicit
 * error instead of producing an arbitrary order.
 */
export function deriveStacks(input: StackPullRequest[]): StackChain[] {
  const prs = input.map(normalizeInput);
  const byBranch = new Map<string, StackPullRequest>();
  for (const pr of prs) {
    if (byBranch.has(pr.branch)) {
      throw new StackModelError(`Duplicate pull request for branch '${pr.branch}'.`);
    }
    byBranch.set(pr.branch, pr);
  }

  const children = new Map<string, StackPullRequest[]>();
  for (const pr of prs) {
    const list = children.get(pr.base) ?? [];
    list.push(pr);
    children.set(pr.base, list);
  }
  for (const list of children.values()) list.sort(compareNodes);

  const roots = prs
    .filter((pr) => !byBranch.has(pr.base))
    .sort((a, b) => a.base.localeCompare(b.base) || compareNodes(a, b));
  if (prs.length > 0 && roots.length === 0) {
    throw new StackModelError(
      `Cycle detected in pull-request stack: ${prs.map((pr) => pr.branch).sort().join(', ')}.`,
    );
  }

  const chains: StackChain[] = [];
  const visited = new Set<string>();

  const walk = (
    node: StackPullRequest,
    prefix: StackNode[],
    chainBase: string,
  ): void => {
    if (prefix.some((entry) => entry.branch === node.branch)) {
      const cycle = [...prefix.map((entry) => entry.branch), node.branch].join(' -> ');
      throw new StackModelError(`Cycle detected in pull-request stack: ${cycle}.`);
    }
    visited.add(node.branch);
    const stackNode: StackNode = {
      ...node,
      state: normalizePullRequestState(node.state),
      position: prefix.length,
    };
    const path = [...prefix, stackNode];
    const next = children.get(node.branch) ?? [];
    if (next.length === 0) {
      chains.push({
        id: path.map((entry) => entry.branch).join(' -> '),
        base: chainBase,
        nodes: path,
      });
      return;
    }
    for (const child of next) walk(child, path, chainBase);
  };

  for (const root of roots) walk(root, [], root.base);

  const unvisited = prs.filter((pr) => !visited.has(pr.branch));
  if (unvisited.length > 0) {
    const cycle = unvisited.map((pr) => pr.branch).sort().join(' -> ');
    throw new StackModelError(`Cycle detected in pull-request stack: ${cycle}.`);
  }

  chains.sort((a, b) => a.base.localeCompare(b.base) || a.id.localeCompare(b.id));
  return chains;
}

/** Deterministic plain-text status view, oldest -> newest per chain. */
export function renderStackStatus(chains: StackChain[]): string {
  if (chains.length === 0) return 'No stacked pull requests found.\n';
  const lines: string[] = [];
  for (const chain of chains) {
    lines.push(`Stack on ${chain.base} (${chain.nodes.length} PR${chain.nodes.length === 1 ? '' : 's'})`);
    for (const node of chain.nodes) {
      const number = node.number !== undefined ? `#${node.number} ` : '';
      const title = node.title ? `  ${node.title}` : '';
      lines.push(
        `  ${'  '.repeat(node.position)}${number}${node.state.padEnd(7)} ${node.branch} -> ${node.base}${title}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function effectiveTarget(chain: StackChain, index: number): string {
  const parent = chain.nodes[index - 1];
  if (!parent) return chain.base;
  // Once a lower PR merges, its branch may be gone; children retarget trunk.
  return parent.state === 'merged' ? chain.base : parent.branch;
}

async function assertCleanWorktree(git: CommandRunner, cwd: string): Promise<void> {
  const status = assertOk(
    await git('git', ['status', '--porcelain'], { cwd }),
    'git status --porcelain',
  );
  if (status.stdout.trim() !== '') {
    const files = status.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 8);
    throw new DirtyWorktreeError(
      `Refusing to restack: worktree is dirty (${files.join(', ')}${files.length === 8 ? ', ...' : ''}). Commit or stash changes first.`,
    );
  }
}

export interface RestackOptions {
  chains: StackChain[];
  gitRunner: CommandRunner;
  cwd: string;
  /** Perform the rebases. Default false: report the plan only. */
  apply?: boolean;
}

/**
 * Rebase every child in each chain onto its parent's current tip (or onto
 * trunk when the parent PR has merged). Dry-run by default.
 */
export async function restackStacks(options: RestackOptions): Promise<RestackResult> {
  const { chains, gitRunner, cwd } = options;
  const apply = options.apply ?? false;
  if (apply) await assertCleanWorktree(gitRunner, cwd);

  const steps: RestackStep[] = [];
  let stoppedAt: RestackResult['stoppedAt'];

  for (const chain of chains) {
    if (chain.nodes.length < 2) continue;
    for (let i = 1; i < chain.nodes.length; i += 1) {
      const node = chain.nodes[i]!;
      const parent = chain.nodes[i - 1]!;
      const target = effectiveTarget(chain, i);
      const command = ['git', 'rebase', target, node.branch];

      const ancestor = await gitRunner(
        'git',
        ['merge-base', '--is-ancestor', target, node.branch],
        { cwd },
      );
      if (ancestor.exitCode === 0) {
        steps.push({
          chainId: chain.id,
          branch: node.branch,
          base: parent.branch,
          target,
          status: 'up-to-date',
          command,
        });
        continue;
      }
      if (ancestor.exitCode !== 1) {
        const detail = (ancestor.stderr || ancestor.stdout).trim();
        throw new StackModelError(
          `Cannot check whether '${node.branch}' contains '${target}' (exit ${ancestor.exitCode})${detail ? `: ${detail}` : ''}.`,
        );
      }

      if (!apply) {
        steps.push({
          chainId: chain.id,
          branch: node.branch,
          base: parent.branch,
          target,
          status: 'needs-restack',
          command,
        });
        continue;
      }

      const rebase = await gitRunner('git', ['rebase', target, node.branch], { cwd });
      if (rebase.exitCode === 0) {
        steps.push({
          chainId: chain.id,
          branch: node.branch,
          base: parent.branch,
          target,
          status: 'rebased',
          command,
        });
        continue;
      }

      const detail = (rebase.stderr || rebase.stdout).trim();
      // Leave the repository clean: abort the partial rebase before stopping.
      await gitRunner('git', ['rebase', '--abort'], { cwd });
      steps.push({
        chainId: chain.id,
        branch: node.branch,
        base: parent.branch,
        target,
        status: 'conflict',
        command,
        detail,
      });
      stoppedAt = { branch: node.branch, target, detail };
      const message = `Restack stopped on conflict while rebasing '${node.branch}' onto '${target}'. The rebase was aborted; remaining branches were not restacked.${detail ? `\n${detail}` : ''}`;
      return { dryRun: false, steps, stoppedAt, message };
    }
  }

  const pending = steps.filter((step) => step.status === 'needs-restack').length;
  const rebased = steps.filter((step) => step.status === 'rebased').length;
  const message = apply
    ? `Restack complete: ${rebased} rebased, ${steps.length - rebased} already up to date.`
    : pending === 0
      ? 'All stacked branches are up to date; nothing to restack.'
      : `Dry run: ${pending} branch${pending === 1 ? '' : 'es'} need restacking. Re-run with --apply to perform the rebases.`;
  return { dryRun: !apply, steps, message };
}

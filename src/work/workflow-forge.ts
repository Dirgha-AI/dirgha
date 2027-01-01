/**
 * work/workflow-forge.ts — forge backend for the developer workflow.
 *
 * GitHub is the first forge backend: `gh pr view --json` reads the PR's
 * state, head SHA, base and URL so the state machine can verify that a
 * `submit` or `merge` transition refers to a real pull request at a real
 * head commit. The runner is injectable, so tests drive a fake forge and
 * dry runs never touch the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execCommandRunner, type CommandRunner } from '../git/runner.js';
import { WorkItemError } from './types.js';

export type ForgePullRequestState = 'open' | 'closed' | 'merged';

export interface ForgePullRequest {
  repo: string;
  number: number;
  state: ForgePullRequestState;
  head_sha: string;
  base?: string;
  url?: string;
}

export interface WorkflowForge {
  readonly kind: string;
  readPullRequest(repo: string, pr: number): Promise<ForgePullRequest>;
}

export interface GitHubForgeOptions {
  runner?: CommandRunner;
  cwd?: string;
}

const REPO = /^[^/\s]+\/[^/\s]+$/;

interface GhPullRequest {
  state?: string | null;
  headRefOid?: string | null;
  baseRefName?: string | null;
  url?: string | null;
}

export function createGitHubForge(options: GitHubForgeOptions = {}): WorkflowForge {
  const runner = options.runner ?? execCommandRunner;
  const cwd = options.cwd ?? process.cwd();
  return {
    kind: 'github',
    async readPullRequest(repo: string, pr: number): Promise<ForgePullRequest> {
      if (!REPO.test(repo)) {
        throw new WorkItemError(`GitHub forge requires a repo in owner/name form (got '${repo}').`);
      }
      if (!Number.isInteger(pr) || pr < 1) {
        throw new WorkItemError(`GitHub forge requires a positive pull request number (got '${String(pr)}').`);
      }
      const result = await runner(
        'gh',
        ['pr', 'view', String(pr), '--repo', repo, '--json', 'state,headRefOid,baseRefName,url'],
        { cwd },
      );
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        throw new WorkItemError(
          `gh pr view ${pr} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`,
        );
      }
      let parsed: GhPullRequest;
      try {
        parsed = JSON.parse(result.stdout) as GhPullRequest;
      } catch {
        throw new WorkItemError(`gh pr view returned non-JSON: ${result.stdout.slice(0, 200)}`);
      }
      const rawState = (parsed.state ?? '').toUpperCase();
      const state: ForgePullRequestState =
        rawState === 'MERGED' ? 'merged' : rawState === 'CLOSED' ? 'closed' : 'open';
      const headSha = (parsed.headRefOid ?? '').trim();
      if (!/^[0-9a-f]{40}$/i.test(headSha)) {
        throw new WorkItemError(`gh pr view returned no usable head commit for ${repo}#${pr}.`);
      }
      return {
        repo,
        number: pr,
        state,
        head_sha: headSha,
        ...(parsed.baseRefName ? { base: parsed.baseRefName } : {}),
        ...(parsed.url ? { url: parsed.url } : {}),
      };
    },
  };
}

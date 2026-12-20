/**
 * A scripted fake `GitWorkspaceClient` for the Git panel tests. Every method
 * is a vi.fn() so tests can assert call counts and arguments, and control the
 * outcome (resolve, reject, or a per-test default).
 */

import { vi, type Mock } from "vitest";

import type {
  GitBranch,
  GitPullRequestFile,
  GitPullRequestListResult,
  GitPullRequestSummary,
  GitStatus,
} from "../../../generated/app-server";
import type { GitWorkspaceClient } from "../client";

export function makeStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    repositoryRoot: "/repo",
    branch: "main",
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    detached: false,
    entries: [],
    ...overrides,
  };
}

export function makeBranch(overrides: Partial<GitBranch> = {}): GitBranch {
  return { name: "main", current: false, remote: false, ...overrides };
}

export function makePr(
  overrides: Partial<GitPullRequestSummary> = {},
): GitPullRequestSummary {
  return {
    number: 1,
    title: "Add git panel",
    state: "open",
    htmlUrl: "https://github.com/o/r/pull/1",
    headRef: "feat/git",
    baseRef: "main",
    author: "alice",
    additions: 10,
    deletions: 2,
    updatedAt: "2026-12-20T00:00:00Z",
    checks: { status: "success", conclusion: "success", total: 2, succeeded: 2, failed: 0, pending: 0 },
    reviewState: "APPROVED",
    ...overrides,
  };
}

export function makePrFile(
  overrides: Partial<GitPullRequestFile> = {},
): GitPullRequestFile {
  return { path: "desktop/App.tsx", status: "modified", additions: 4, deletions: 1, ...overrides };
}

/** A `GitWorkspaceClient` whose every method is a vitest mock. */
export type FakeGitClient = {
  [K in keyof GitWorkspaceClient]: Mock<GitWorkspaceClient[K]>;
};

export function makeFakeClient(): FakeGitClient {
  const status = vi.fn(async (): Promise<GitStatus> => makeStatus());
  const branches = vi.fn(
    async (): Promise<GitBranch[]> => [
      makeBranch({ name: "main", current: true }),
      makeBranch({ name: "feat/x", current: false }),
      makeBranch({ name: "origin/main", current: false, remote: true }),
    ],
  );
  const pullRequests = vi.fn(
    async (): Promise<GitPullRequestListResult> => ({
      available: true,
      source: "api",
      reason: null,
      pullRequests: [makePr()],
    }),
  );
  const checkout = vi.fn(
    async (branch: string): Promise<{ branch: string; changed: boolean }> => ({
      branch,
      changed: true,
    }),
  );
  const pullRequestFiles = vi.fn(
    async (number: number): Promise<GitPullRequestFile[]> => [makePrFile()],
  );

  return { status, branches, pullRequests, checkout, pullRequestFiles };
}
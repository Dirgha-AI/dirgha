/**
 * Inject + adapt a Git workspace client over the app-server RPC contract.
 *
 * The panel consumes a narrow `GitWorkspaceClient` interface so its tests can
 * inject a fake. The production implementation, `AppServerGitClient`, adapts
 * the shared `ClientRuntime` (native IPC or browser HTTP) to the `git/*`
 * methods: `git/status` for working-tree state, `git/branch/list` and
 * `git/branch/checkout` for branches, and `git/pull-request/list` /
 * `git/pull-request/diff` for the forge-owned review queue.
 *
 * "Git unavailable" is a first-class outcome, never a fabricated empty list:
 * a repository with no GitHub remote, a missing Git binary, or a disconnected
 * app server is reported as such instead of being rendered as "no branches".
 * Rejections propagate unchanged so the hook can read their stable code.
 */

import type {
  GitBranch,
  GitPullRequestFile,
  GitPullRequestDiff,
  GitPullRequestListResult,
  GitPullRequestSummary,
  GitStatus,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { normalizeTransportError } from "../../rpc/errors";

export type {
  GitBranch,
  GitPullRequestFile,
  GitPullRequestSummary,
  GitStatus,
};
export type { GitPullRequestListResult, GitPullRequestDiff };

/** The surface the Git panel depends on; fakes implement it in tests. */
export interface GitWorkspaceClient {
  /** Working-tree status (branch, upstream, ahead/behind, changed entries). */
  status(): Promise<GitStatus>;
  /** Local and remote branches, current branch first. */
  branches(): Promise<GitBranch[]>;
  /** Pull requests for the repository's GitHub origin remote. */
  pullRequests(): Promise<GitPullRequestListResult>;
  /** Check out a branch by name. */
  checkout(branch: string): Promise<{ branch: string; changed: boolean }>;
  /** The remote PR and its bounded changed-file diff. */
  pullRequestDiff(number: number): Promise<GitPullRequestDiff>;
  /** Changed files of one pull request, retained by the existing PR summary. */
  pullRequestFiles(number: number): Promise<GitPullRequestFile[]>;
}

/** Stable transport codes that mean "Git cannot be reached right now". */
const UNAVAILABLE_CODES = new Set([
  "NOT_CONNECTED",
  "CONNECTION_LOST",
  "DISCONNECTED",
]);

/**
 * Whether a rejection means Git is unavailable (offline, no repository, or a
 * missing Git binary) rather than a transient action failure. Fails closed:
 * an unrecognized error is treated as unavailable so the panel never shows
 * data it could not actually read.
 */
export function isGitUnavailable(error: unknown): boolean {
  const transport = normalizeTransportError(error);
  if (UNAVAILABLE_CODES.has(transport.code)) return true;
  const data = transport.data as { code?: unknown } | undefined;
  return (
    typeof data?.code === "string" &&
    (data.code === "GIT_UNAVAILABLE" || data.code === "UNSUPPORTED_METHOD")
  );
}

/** A human message for a rejection, falling back to its stable code. */
export function gitErrorMessage(error: unknown): string {
  const transport = normalizeTransportError(error);
  return transport.message || transport.code;
}

/** The real adapter over a shared app-server runtime, bound to one thread. */
export class AppServerGitClient implements GitWorkspaceClient {
  constructor(
    private readonly runtime: Pick<ClientRuntime, "request">,
    private readonly threadId: string,
  ) {}

  status(): Promise<GitStatus> {
    return this.runtime
      .request("git/status", { threadId: this.threadId })
      .then((value) => value.status);
  }

  branches(): Promise<GitBranch[]> {
    return this.runtime
      .request("git/branch/list", { threadId: this.threadId })
      .then((value) => value.branches);
  }

  pullRequests(): Promise<GitPullRequestListResult> {
    return this.runtime.request("git/pull-request/list", {
      threadId: this.threadId,
    });
  }

  checkout(branch: string): Promise<{ branch: string; changed: boolean }> {
    return this.runtime.request("git/branch/checkout", {
      threadId: this.threadId,
      branch,
    });
  }

  pullRequestDiff(number: number): Promise<GitPullRequestDiff> {
    return this.runtime.request("git/pull-request/diff", { threadId: this.threadId, number });
  }

  pullRequestFiles(number: number): Promise<GitPullRequestFile[]> {
    return this.runtime
      .request("git/pull-request/files", {
        threadId: this.threadId,
        number,
      })
      .then((value) => value.files);
  }
}

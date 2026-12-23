/**
 * State machine for the Git panel: one workspace's status, branches and pull
 * requests, with explicit unavailable and empty outcomes.
 *
 * The three phases are deliberate:
 *   - `loading`        first load (or a refresh) is in flight;
 *   - `unavailable`    Git is not reachable right now (offline / no repo /
 *                      missing binary / disconnected app server) — the panel
 *                      shows "Git unavailable", never empty data;
 *   - `ready`          Git works; empty branches, no open pull requests and a
 *                      workspace with no GitHub remote are all `ready` with
 *                      their own stated reason, never a fabricated list.
 * A checkout or changed-files action that fails surfaces `actionError` without
 * collapsing the rest of the panel. No path fabricates a list.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  GitBranch,
  GitPullRequestFile,
  GitPullRequestListResult,
  GitPullRequestSummary,
  GitStatus,
} from "../../generated/app-server";
import { gitErrorMessage, isGitUnavailable } from "./client";
import type { GitWorkspaceClient } from "./client";

export type GitPhase = "loading" | "ready" | "unavailable";

export interface GitWorkspaceState {
  phase: GitPhase;
  status: GitStatus | null;
  branches: GitBranch[];
  prList: GitPullRequestListResult | null;
  /** Changed files for the currently inspected pull request, if any. */
  prFiles: GitPullRequestFile[] | null;
  prFilesNumber: number | null;
  /** Why pull requests specifically are absent, when Git itself works. */
  prUnavailableReason: string | null;
  unavailableReason: string | null;
  actionError: string | null;
  pendingAction: "checkout" | "files" | null;
}

export interface GitWorkspaceController extends GitWorkspaceState {
  refresh(): Promise<void>;
  checkout(branch: string): Promise<void>;
  togglePullRequestFiles(pr: GitPullRequestSummary): Promise<void>;
  dismissActionError(): void;
}

const initial: GitWorkspaceState = {
  phase: "loading",
  status: null,
  branches: [],
  prList: null,
  prFiles: null,
  prFilesNumber: null,
  prUnavailableReason: null,
  unavailableReason: null,
  actionError: null,
  pendingAction: null,
};

export function useGitWorkspace(
  client: GitWorkspaceClient | null,
  workspaceKey: string | null,
): GitWorkspaceController {
  const [state, setState] = useState<GitWorkspaceState>(initial);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    if (!client || !workspaceKey) {
      setState({ ...initial, phase: "unavailable", unavailableReason: "no workspace" });
      return;
    }
    setState((previous) => ({ ...previous, phase: "loading", unavailableReason: null }));
    const [status, branches, prList] = await Promise.allSettled([
      client.status(),
      client.branches(),
      client.pullRequests(),
    ]);
    if (current !== generation.current) return;

    if (status.status === "rejected" || branches.status === "rejected") {
      const failed =
        status.status === "rejected" ? status : branches.status === "rejected" ? branches : null;
      const reason = gitErrorMessage(failed ? failed.reason : "Git unavailable");
      // Fail closed: without status or branches there is no honest panel.
      setState({
        ...initial,
        phase: "unavailable",
        unavailableReason: reason,
      });
      return;
    }
    const okStatus: GitStatus = status.value;
    const okBranches: GitBranch[] = branches.value;
    if (prList.status === "rejected") {
      setState({
        ...initial,
        phase: "ready",
        status: okStatus,
        branches: okBranches,
        prList: null,
        prUnavailableReason: gitErrorMessage(prList.reason),
      });
      return;
    }
    setState({
      ...initial,
      phase: "ready",
      status: okStatus,
      branches: okBranches,
      prList: prList.value,
      prUnavailableReason:
        prList.value.available ? null : prList.value.reason,
    });
  }, [client, workspaceKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const checkout = useCallback(
    async (branch: string) => {
      if (!client || !workspaceKey) return;
      const current = ++generation.current;
      setState((previous) => ({
        ...previous,
        pendingAction: "checkout",
        actionError: null,
      }));
      try {
        await client.checkout(branch);
        if (current !== generation.current) return;
        await refresh();
      } catch (error) {
        if (current !== generation.current) return;
        if (isGitUnavailable(error)) {
          setState({
            ...initial,
            phase: "unavailable",
            unavailableReason: gitErrorMessage(error),
          });
          return;
        }
        setState((previous) => ({
          ...previous,
          pendingAction: null,
          actionError: gitErrorMessage(error),
        }));
      }
    },
    [client, workspaceKey, refresh],
  );

  const togglePullRequestFiles = useCallback(
    async (pr: GitPullRequestSummary) => {
      if (!client || !workspaceKey) return;
      if (state.prFilesNumber === pr.number) {
        setState((previous) => ({
          ...previous,
          prFiles: null,
          prFilesNumber: null,
          actionError: null,
        }));
        return;
      }
      const current = ++generation.current;
      setState((previous) => ({
        ...previous,
        pendingAction: "files",
        actionError: null,
      }));
      try {
        const files = await client.pullRequestFiles(pr.number);
        if (current !== generation.current) return;
        setState((previous) => ({
          ...previous,
          pendingAction: null,
          prFiles: files,
          prFilesNumber: pr.number,
        }));
      } catch (error) {
        if (current !== generation.current) return;
        setState((previous) => ({
          ...previous,
          pendingAction: null,
          actionError: gitErrorMessage(error),
        }));
      }
    },
    [client, workspaceKey, state.prFilesNumber],
  );

  const dismissActionError = useCallback(() => {
    setState((previous) => ({ ...previous, actionError: null }));
  }, []);

  return {
    ...state,
    refresh,
    checkout,
    togglePullRequestFiles,
    dismissActionError,
  };
}
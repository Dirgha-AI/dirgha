/**
 * The Git panel: branches, working-tree status, and pull requests for the
 * current workspace, with refresh, checkout, open-in-browser and
 * changed-files actions.
 *
 * The panel is a pure view over `GitWorkspaceClient` (passed in). Populate it
 * from the app-server with `useGitPanelClient`, or inject a fake in tests.
 * When Git is unavailable the panel shows a clear "Git unavailable" state and
 * renders no branches, status, or pull requests — it never fabricates data.
 */

import { useState } from "react";
import { GitBranch as GitBranchIcon, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  GitBranch,
  GitPullRequestChecks,
  GitPullRequestSummary,
} from "../../generated/app-server";
import type { GitWorkspaceClient } from "./client";
import { useGitWorkspace } from "./useGitWorkspace";
import { PullRequestReview } from "./PullRequestReview";
import styles from "./GitPanel.module.css";

// Kept as a re-export so existing imports keep working; callers that only
// need the hook should import it from ./useGitPanelClient so this component
// stays in its own lazy chunk.
export { useGitPanelClient } from "./useGitPanelClient";

export interface GitPanelProps {
  client: GitWorkspaceClient | null;
  workspaceKey: string | null;
}

type Translate = (key: string, defaultValue: string, options?: Record<string, unknown>) => string;

function checksBadge(checks: GitPullRequestChecks, t: Translate): string {
  if (checks.total === 0) return t("git.checks.none", "no checks");
  if (checks.failed > 0) return t("git.checks.failed", "checks failed");
  if (checks.pending > 0) return t("git.checks.pending", "checks pending");
  return t("git.checks.success", "checks passing");
}

function reviewBadge(reviewState: string | null, t: Translate): string {
  if (reviewState === "APPROVED") return t("git.review.approved", "approved");
  if (reviewState === "CHANGES_REQUESTED") return t("git.review.changesRequested", "changes requested");
  return "";
}

function changedLabel(status: import("../../generated/app-server").GitStatus | null, t: Translate): string {
  if (!status) return "";
  const count = status.entries.length;
  if (!status.branch) return t("git.status.detached", "detached HEAD");
  if (count === 0) return t("git.status.clean", "clean worktree");
  return t("git.status.changed", "{{count}} changed file(s)", { count });
}

export function GitPanel({ client, workspaceKey }: GitPanelProps) {
  const { t } = useTranslation();
  const workspace = useGitWorkspace(client, workspaceKey);

  return (
    <div className={styles.panel} aria-label={t("git.panel.label", "Git")}>
      <header className={styles.header}>
        <span className={styles.eyebrow}>
          <GitBranchIcon size={14} />
          {t("git.panel.eyebrow", "Git workspace")}
        </span>
        {workspaceKey ? (
          <button
            type="button"
            className={styles.refresh}
            onClick={() => void workspace.refresh()}
            disabled={workspace.phase === "loading"}
            aria-label={t("git.panel.refresh", "Refresh Git panel")}
          >
            <RefreshCw size={14} />
          </button>
        ) : null}
      </header>

      {workspace.phase === "loading" ? (
        <p className={styles.state}>{t("git.panel.loading", "Loading…")}</p>
      ) : null}

      {workspace.phase === "unavailable" ? (
        <div className={styles.unavailable} role="status">
          <p className={styles.unavailableTitle}>
            {t("git.panel.unavailable", "Git unavailable")}
          </p>
          {workspace.unavailableReason ? (
            <p className={styles.unavailableReason}>{workspace.unavailableReason}</p>
          ) : null}
          <button
            type="button"
            className={styles.retry}
            onClick={() => void workspace.refresh()}
          >
            {t("git.panel.retry", "Retry")}
          </button>
        </div>
      ) : null}

      {workspace.phase === "ready" ? (
        <div className={styles.body}>
          <section className={styles.section} aria-label={t("git.status.label", "Working tree")}>
            <p className={styles.statusLine} data-testid="git-status-line">
              <span className={styles.branchName}>
                {workspace.status?.branch ?? t("git.status.noBranch", "no branch")}
              </span>
              <span className={styles.statusMeta}>
                {changedLabel(workspace.status, t)}
              </span>
            </p>
            {workspace.status && typeof workspace.status.ahead === "number" && workspace.status.behind > 0 ? (
              <p className={styles.statusMeta}>
                {t("git.status.behind", "{{behind}} behind", { behind: workspace.status.behind })}
              </p>
            ) : null}
          </section>

          {workspace.branches.length === 0 &&
          workspace.prList?.available &&
          workspace.prList.pullRequests.length === 0 ? (
            <p className={styles.state}>{t("git.panel.empty", "No branches or pull requests.")}</p>
          ) : (
            <>
              <BranchesSection
                branches={workspace.branches}
                pending={workspace.pendingAction === "checkout"}
                onCheckout={(branch) => void workspace.checkout(branch)}
              />
              <PullRequestsSection
                prList={workspace.prList}
                prUnavailableReason={workspace.prUnavailableReason}
                client={client}
                onRefresh={() => void workspace.refresh()}
                prFiles={workspace.prFiles}
                prFilesNumber={workspace.prFilesNumber}
                pendingFiles={workspace.pendingAction === "files"}
                onToggleFiles={(pr) => void workspace.togglePullRequestFiles(pr)}
              />
            </>
          )}

          {workspace.actionError ? (
            <div className={styles.error} role="alert">
              <span>{workspace.actionError}</span>
              <button
                type="button"
                className={styles.dismiss}
                onClick={workspace.dismissActionError}
                aria-label={t("git.panel.dismissError", "Dismiss error")}
              >
                ×
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface BranchesSectionProps {
  branches: GitBranch[];
  pending: boolean;
  onCheckout(branch: string): void;
}

function BranchesSection({ branches, pending, onCheckout }: BranchesSectionProps) {
  const { t } = useTranslation();
  if (branches.length === 0) return null;
  return (
    <section className={styles.section} aria-label={t("git.branches.label", "Branches")}>
      <h3 className={styles.sectionTitle}>{t("git.branches.title", "Branches")}</h3>
      <ul className={styles.list}>
        {branches.map((branch) => (
          <li key={branch.name} className={styles.branchRow} data-current={branch.current || undefined}>
            <span className={styles.branchName}>{branch.name}</span>
            {branch.remote ? (
              <span className={styles.tag}>{t("git.branches.remote", "remote")}</span>
            ) : null}
            {branch.current ? (
              <span className={styles.currentTag}>{t("git.branches.current", "current")}</span>
            ) : (
              <button
                type="button"
                className={styles.checkout}
                disabled={pending}
                onClick={() => onCheckout(branch.name)}
              >
                {t("git.branches.checkout", "Checkout")}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

interface PullRequestsSectionProps {
  prList: import("../../generated/app-server").GitPullRequestListResult | null;
  prUnavailableReason: string | null;
  client: GitWorkspaceClient | null;
  onRefresh(): void;
  prFiles: import("../../generated/app-server").GitPullRequestFile[] | null;
  prFilesNumber: number | null;
  pendingFiles: boolean;
  onToggleFiles(pr: GitPullRequestSummary): void;
}

function PullRequestsSection({
  prList,
  prUnavailableReason,
  client,
  onRefresh,
  prFiles,
  prFilesNumber,
  pendingFiles,
  onToggleFiles,
}: PullRequestsSectionProps) {
  const { t } = useTranslation();
  const [reviewOpen, setReviewOpen] = useState(false);
  // `source: null` is the app-server's own signal that the workspace has no
  // GitHub origin remote, as opposed to a remote read that failed. The two
  // deserve different words: nothing is broken in the first case.
  const noRemote = prList !== null && !prList.available && prList.source === null;
  return (
    <section className={styles.section} aria-label={t("git.pr.label", "Pull requests")}>
      <h3 className={styles.sectionTitle}>{t("git.pr.title", "Pull requests")}</h3>
      {noRemote ? (
        <p className={styles.prUnavailable} data-git-pr-remote="absent">
          {t(
            "git.pr.noRemote",
            "This workspace has no GitHub origin remote, so there are no pull requests to list. Branches and working-tree changes above still work.",
          )}
        </p>
      ) : prUnavailableReason ? (
        <p className={styles.prUnavailable}>
          {t("git.pr.unavailable", "Pull requests unavailable: {{reason}}", {
            reason: prUnavailableReason,
          })}
        </p>
      ) : null}
      {prList?.available && prList.pullRequests.length === 0 ? (
        <p className={styles.state}>{t("git.pr.empty", "No open pull requests.")}</p>
      ) : null}
      {prList?.available && prList.pullRequests.length > 0 ? (
        <button type="button" className={styles.filesToggle} aria-expanded={reviewOpen} aria-controls="pull-request-review" onClick={() => setReviewOpen((value) => !value)}>
          Review queue and diff
        </button>
      ) : null}
      {reviewOpen && prList?.available && prList.pullRequests.length > 0 ? (
        <div className={styles.review} id="pull-request-review">
          <PullRequestReview client={client} pullRequests={prList.pullRequests} viewer={prList.viewer ?? null} onRefresh={onRefresh} />
        </div>
      ) : null}
      {prList && prList.pullRequests.length > 0 ? (
        <ul className={styles.list}>
          {prList.pullRequests.map((pr) => (
            <li key={pr.number} className={styles.prRow}>
              <div className={styles.prHeader}>
                <a
                  className={styles.prTitle}
                  href={pr.htmlUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  #{pr.number} {pr.title}
                </a>
                <span className={styles.prState} data-state={pr.state}>
                  {pr.state}
                </span>
              </div>
              <div className={styles.prMeta}>
                <span className={styles.tag} data-tone={checksTone(pr.checks)}>
                  {checksBadge(pr.checks, t)}
                </span>
                {reviewBadge(pr.reviewState, t) ? (
                  <span className={styles.tag} data-tone={reviewTone(pr.reviewState)}>
                    {reviewBadge(pr.reviewState, t)}
                  </span>
                ) : null}
                <span className={styles.tag}>
                  +{pr.additions} −{pr.deletions}
                </span>
                <button
                  type="button"
                  className={styles.filesToggle}
                  disabled={pendingFiles}
                  onClick={() => onToggleFiles(pr)}
                  aria-expanded={prFilesNumber === pr.number}
                >
                  {prFilesNumber === pr.number
                    ? t("git.pr.hideFiles", "Hide files")
                    : t("git.pr.showFiles", "View files")}
                </button>
              </div>
              {prFilesNumber === pr.number && prFiles ? (
                <ul className={styles.fileList}>
                  {prFiles.length === 0 ? (
                    <li className={styles.state}>
                      {t("git.pr.noFiles", "No changed files.")}
                    </li>
                  ) : (
                    prFiles.map((file) => (
                      <li key={file.path} className={styles.fileRow}>
                        <span className={styles.filePath}>{file.path}</span>
                        <span className={styles.fileMeta} data-status={file.status}>
                          {file.status}
                        </span>
                        <span className={styles.fileMeta}>
                          +{file.additions} −{file.deletions}
                        </span>
                      </li>
                    ))
                  )}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function checksTone(checks: GitPullRequestChecks): string {
  if (checks.failed > 0) return "danger";
  if (checks.pending > 0) return "attention";
  if (checks.total > 0) return "success";
  return "neutral";
}

function reviewTone(reviewState: string | null): string {
  return reviewState === "CHANGES_REQUESTED" ? "attention" : "success";
}
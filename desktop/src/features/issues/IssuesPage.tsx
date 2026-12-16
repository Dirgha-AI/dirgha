/**
 * GitHub Issues (control-plane backed) — lists a repository's issues through
 * GET /api/v1/github/issues on the configured control plane. No control
 * plane, no GitHub connection, and an empty result are three different
 * answers and are stated as three different messages; nothing is invented.
 */

import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import styles from "../management/ManagementWorkspace.module.css";
import {
  ControlPlaneClient,
  targetOf,
  type GitHubIssuesResult,
} from "../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
} from "../controlplane/controlPlaneConnection";

type IssueStateFilter = "open" | "closed" | "all";

const REPO_STORAGE_KEY = "dirgha.issues.repo";
const STATE_STORAGE_KEY = "dirgha.issues.state";

function storedRepo(): string {
  try {
    return localStorage.getItem(REPO_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storedState(): IssueStateFilter {
  try {
    const value = localStorage.getItem(STATE_STORAGE_KEY);
    return value === "closed" || value === "all" ? value : "open";
  } catch {
    return "open";
  }
}

function persist(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A webview with storage disabled still lists issues for this session.
  }
}

function dateLabel(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function IssuesPage() {
  const { t } = useTranslation();
  const [connection] = useState(loadConnection);
  const usable = connectionUsable(connection);
  const [repo, setRepo] = useState(storedRepo);
  const [stateFilter, setStateFilter] = useState<IssueStateFilter>(storedState);
  const [result, setResult] = useState<GitHubIssuesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  const loadIssues = async (repoValue: string, stateValue: IssueStateFilter) => {
    const trimmed = repoValue.trim();
    if (!usable || !trimmed) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const client = new ControlPlaneClient(targetOf(connection));
      const next = await client.getGitHubIssues(trimmed, stateValue, controller.signal);
      if (controller.signal.aborted) return;
      setResult(next);
    } catch (loadError) {
      if (controller.signal.aborted) return;
      setResult(null);
      setError(
        loadError instanceof Error
          ? loadError.message
          : t("issues.error", "Could not load GitHub issues."),
      );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  // Fetch on mount when a repo was persisted from a previous visit.
  useEffect(() => {
    if (!usable || !repo.trim()) return;
    void loadIssues(repo, stateFilter);
    return () => controllerRef.current?.abort();
    // Mount-only: later repo/state edits load on submit/Refresh, not per keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onRepoChange = (value: string) => {
    setRepo(value);
    persist(REPO_STORAGE_KEY, value);
  };

  const onStateChange = (value: IssueStateFilter) => {
    setStateFilter(value);
    persist(STATE_STORAGE_KEY, value);
  };

  return (
    <section className={styles.page} aria-labelledby="issues-title">
      <header className={styles.pageHeader}>
        <div>
          <h1 id="issues-title">{t("issues.title", "Issues")}</h1>
          <p>
            {t(
              "issues.description",
              "GitHub issues for a repository, listed through your control plane.",
            )}
          </p>
        </div>
      </header>

      {!usable ? (
        <p className={styles.warningBlock}>
          {t(
            "issues.unconfigured",
            "Connect a control plane in Connection settings to list GitHub issues.",
          )}
        </p>
      ) : null}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void loadIssues(repo, stateFilter);
        }}
      >
        <div className={styles.formGrid}>
          <label>
            {t("issues.repo", "Repository")}
            <input
              value={repo}
              onChange={(event) => onRepoChange(event.target.value)}
              placeholder={t("issues.repoPlaceholder", "owner/name")}
              spellCheck={false}
            />
          </label>
          <label>
            {t("issues.state", "State")}
            <select
              value={stateFilter}
              onChange={(event) =>
                onStateChange(event.target.value as IssueStateFilter)
              }
            >
              <option value="open">{t("issues.state.open", "Open")}</option>
              <option value="closed">{t("issues.state.closed", "Closed")}</option>
              <option value="all">{t("issues.state.all", "All")}</option>
            </select>
          </label>
        </div>
        <div className={styles.formActions}>
          <span>
            {t(
              "issues.hint",
              "Enter a GitHub repository as owner/name, then refresh.",
            )}
          </span>
          <button
            className={styles.primaryButton}
            type="submit"
            disabled={!usable || loading || !repo.trim()}
          >
            <RefreshCw size={14} />
            {t("issues.refresh", "Refresh")}
          </button>
        </div>
      </form>

      {loading ? (
        <p className={styles.note} role="status">
          {t("issues.loading", "Loading issues…")}
        </p>
      ) : error ? (
        <p className={styles.errorBanner} role="alert">
          {error}
        </p>
      ) : result && !result.connected ? (
        <p className={styles.warningBlock}>
          {t(
            "issues.notConnected",
            "GitHub is not connected. Sign in with GitHub or pass a token.",
          )}
        </p>
      ) : result && result.issues.length === 0 ? (
        <p className={styles.emptyCopy}>
          {t("issues.empty", "No issues match.")}
        </p>
      ) : result ? (
        <div className={styles.cardList}>
          {result.issues.map((issue) => (
            <article className={styles.card} key={issue.number}>
              <header>
                <div>
                  <p className={styles.eyebrow}>#{issue.number}</p>
                  <h2>
                    {issue.htmlUrl ? (
                      <a href={issue.htmlUrl} target="_blank" rel="noreferrer">
                        {issue.title}
                      </a>
                    ) : (
                      issue.title
                    )}
                  </h2>
                </div>
                {issue.state ? (
                  <div className={styles.headerActions}>
                    <span className={styles.badge} data-status={issue.state}>
                      {issue.state}
                    </span>
                  </div>
                ) : null}
              </header>
              {issue.labels.length ? (
                <p>
                  {issue.labels.map((label) => (
                    <span className={styles.badge} key={label}>
                      {label}
                    </span>
                  ))}
                </p>
              ) : null}
              <dl className={styles.metadata}>
                <div>
                  <dt>{t("issues.author", "Author")}</dt>
                  <dd>{issue.author || "—"}</dd>
                </div>
                <div>
                  <dt>{t("issues.updated", "Updated")}</dt>
                  <dd>{dateLabel(issue.updatedAt)}</dd>
                </div>
              </dl>
            </article>
          ))}
        </div>
      ) : usable && !repo.trim() ? (
        <p className={styles.emptyCopy}>
          {t("issues.prompt", "Enter a repository to list its issues.")}
        </p>
      ) : null}
    </section>
  );
}

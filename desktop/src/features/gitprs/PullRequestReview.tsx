// SPDX-License-Identifier: Apache-2.0
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ExternalLinkIcon, RefreshCw } from "lucide-react";
import { gitErrorMessage } from "./client";
import type { GitPullRequestDiff, GitPullRequestSummary, GitWorkspaceClient } from "./client";
import { PullRequestDiffSource } from "./PullRequestDiffSource";
import styles from "./PullRequestReview.module.css";

export function PullRequestReview({ client, pullRequests, viewer, onRefresh }: {
  client: GitWorkspaceClient | null;
  pullRequests: readonly GitPullRequestSummary[];
  viewer: string | null;
  onRefresh(): void;
}) {
  const [open, setOpen] = useState(true);
  const [filter, setFilter] = useState<"open" | "created" | "review">("open");
  const [query, setQuery] = useState("");
  const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
  const [view, setView] = useState<"unified" | "split">("unified");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitPullRequestDiff | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const reload = () => setRevision((value) => value + 1);
  const selectPr = (number: number) => { setSelectedNumber(number); setDiff(null); setError(null); };
  const visible = useMemo(() => pullRequests.filter((pr) =>
    (pr.state === "open" || pr.state === "reopened")
    && (filter === "open" || Boolean(viewer && (filter === "created"
      ? pr.author.toLowerCase() === viewer?.toLowerCase()
      : pr.requestedReviewers?.some((name) => name.toLowerCase() === viewer?.toLowerCase()))))
    && (!query.trim() || `${pr.title} ${pr.author} ${pr.number} ${pr.headRef}`.toLowerCase().includes(query.trim().toLowerCase()))
  ), [pullRequests, filter, query, viewer]);
  const effectiveNumber = visible.some((pr) => pr.number === selectedNumber) ? selectedNumber : visible[0]?.number ?? null;
  const summary = pullRequests.find((pr) => pr.number === effectiveNumber);

  useEffect(() => {
    const current = ++generation.current;
    setDiff(null);
    setSelectedPath(null);
    setError(null);
    if (!client || effectiveNumber === null) { setLoading(false); return; }
    setLoading(true);
    void client.pullRequestDiff(effectiveNumber).then((result) => {
      if (current !== generation.current) return;
      if (result.pullRequest.number !== effectiveNumber) throw new Error("The forge returned a different pull request than the selected one.");
      setDiff(result);
      setSelectedPath(result.files[0]?.path ?? null);
    }).catch((reason: unknown) => {
      if (current === generation.current) setError(gitErrorMessage(reason));
    }).finally(() => {
      if (current === generation.current) setLoading(false);
    });
    return () => { generation.current += 1; };
  }, [client, effectiveNumber, revision]);

  const file = diff?.files.find((entry) => entry.path === selectedPath) ?? diff?.files[0];
  const url = summary?.htmlUrl || diff?.pullRequest.url;
  return <div className={styles.layout}>
    <section className={styles.queue} aria-labelledby="review-queue-heading">
      <div className={styles.queueHeader}>
        <h3 className={styles.title} id="review-queue-heading">Review queue · {visible.length} open</h3>
        <div className={styles.queueActions}>
          <button className={styles.refresh} type="button" aria-expanded={open} aria-controls="review-queue-list" onClick={() => setOpen((value) => !value)}>{open ? "Hide queue" : "Show queue"}</button>
          <button className={styles.refresh} type="button" aria-label="Reload pull requests and diff" onClick={() => { reload(); onRefresh(); }}><RefreshCw size={13} aria-hidden="true" /></button>
        </div>
      </div>
      {open && <>
        <div className={styles.queueActions}>
          <input aria-label="Filter pull requests" placeholder="Filter title, author or number…" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="Review queue filter" aria-describedby={!viewer ? "review-viewer-unavailable" : undefined} value={viewer ? filter : "open"} disabled={!viewer} title={!viewer ? "GitHub identity unavailable. Showing all open PRs." : "Filter pull request queue"} onChange={(event) => setFilter(event.target.value as "open" | "created" | "review")}>
            <option value="open">All open</option><option value="created">Created by me</option><option value="review">Review requested</option>
          </select>
        </div>
        {!viewer ? <p className={styles.status} id="review-viewer-unavailable">GitHub identity unavailable. Showing all open PRs; personal filters are off.</p> : null}
        <div role="listbox" aria-label="Open pull requests" id="review-queue-list">
          {visible.length ? visible.map((pr) => <button role="option" aria-selected={pr.number === effectiveNumber} type="button" key={pr.number} className={styles.row} onClick={() => selectPr(pr.number)}>
            <span className={styles.check} data-status={pr.checks?.status} aria-label={pr.checks?.total ? `${pr.checks.succeeded}/${pr.checks.total} checks passed` : "Checks unavailable"}>#{pr.number}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span className={styles.rowTitle} title={pr.title}><span>{pr.title}</span>{pr.draft ? <span className={styles.draft}>Draft</span> : null}</span>
              <span className={styles.rowMeta}><span>@{pr.author}</span><span className={pr.reviewState === "APPROVED" ? styles.approved : styles.reviewState}>{pr.reviewState === "APPROVED" ? "Approved" : pr.reviewState ? pr.reviewState.toLowerCase().replaceAll("_", " ") : "No reviews yet"}</span><span>+{pr.additions} −{pr.deletions}</span></span>
            </span>
          </button>) : <p className={styles.status}>{query || filter !== "open" ? "No pull requests match this queue." : "No open pull requests."}</p>}
        </div>
        <p className={styles.meta}>The latest 30 updated PRs. Open the forge for review comments and decisions; this viewer is read-only.</p>
      </>}
    </section>
    <section className={styles.detail} aria-label="Pull request diff">
      {!effectiveNumber ? <p className={styles.status}>Select an open pull request to inspect its files and diff. Review decisions remain on the forge.</p> : <>
        <div className={styles.detailHeader}>
          <div className={styles.description}>
            <div>{url ? <a href={url} target="_blank" rel="noreferrer">{summary?.title ?? `Pull request #${effectiveNumber}`} <ArrowUpRight size={12} aria-hidden="true" /></a> : `Pull request #${effectiveNumber}`}</div>
            <div className={styles.meta}>{diff ? `${diff.pullRequest.headRefName || "unknown branch"} → ${diff.pullRequest.baseRefName || "unknown branch"}` : "Reading forge diff…"}</div>
            {diff?.pullRequest.headSha ? <div className={styles.commit}>Head {diff.pullRequest.headSha.slice(0, 12)}</div> : null}
          </div>
          {url ? <a className={styles.external} aria-label="Open review on forge" href={url} target="_blank" rel="noreferrer"><ExternalLinkIcon size={14} aria-hidden="true" /></a> : null}
        </div>
        {loading ? <div className={styles.status} role="status">Loading pull request #{effectiveNumber}…</div> : error ? <div className={styles.status} role="alert"><span>{error}</span><button className={styles.refresh} onClick={reload}>Retry</button></div> : diff ? <>
          <div className={styles.pick}>
            <div className={styles.fileBrowser} role="listbox" aria-label="Changed files">
              {diff.files.map((item) => <button key={`${item.path}-${item.oldPath ?? ""}`} type="button" role="option" aria-selected={item.path === file?.path} title={item.oldPath ? `${item.oldPath} → ${item.path}` : item.path} className={styles.file} onClick={() => setSelectedPath(item.path)}>{item.path}{item.binary ? " (no text patch)" : null}{item.categories.map((category) => <span className={styles.category} key={category}>{category}</span>)}</button>)}
            </div>
          </div>
          <div className={styles.viewToolbar}>
            <span className={styles.meta}>{file ? `${file.path} · +${file.additions} −${file.deletions}` : "No files changed in this PR"}</span>
            <div role="group" aria-label="Diff view"><button className={styles.refresh} aria-pressed={view === "unified"} onClick={() => setView("unified")}>Unified</button><button className={styles.refresh} aria-pressed={view === "split"} onClick={() => setView("split")}>Split</button></div>
          </div>
          {diff.warnings.length ? <ul className={styles.warnings}>{diff.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul> : null}
          <div className={styles.scroll}>{file ? <PullRequestDiffSource file={file} view={view} /> : <p className={styles.status}>This PR has no changed files. Open the forge for its full review context.</p>}</div>
        </> : null}
      </>}
    </section>
  </div>;
}

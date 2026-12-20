/**
 * Mobile views for the session/run list, offline/stream status banner, and
 * diff review. Plain DOM builders so they run in the WebView without adding a
 * runtime dependency, with explicit ARIA labels and a 320px-first layout.
 */

import type { DiffFile, DiffLine } from "./diff";
import { summarizeDiff } from "./diff";
import type { RunStatus, RunSummary } from "./runs";
import type { SseStatus } from "./sse";

export interface RunListViewState {
  runs: readonly RunSummary[];
  selectedRunId?: string | null;
  online: boolean;
  streamStatus: SseStatus;
  /** True when showing cached data while offline. */
  stale?: boolean;
}

export interface RunListHandlers {
  onSelectRun?: (runId: string) => void;
  onRetry?: () => void;
}

export interface DiffReviewOptions {
  selectedPath?: string | null;
  onSelectFile?: (path: string) => void;
}

export interface MobileShellState extends RunListViewState {
  diffFiles?: readonly DiffFile[];
  selectedDiffPath?: string | null;
}

export interface MobileShellHandlers extends RunListHandlers {
  onSelectFile?: (path: string) => void;
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_approval: "Waiting for approval",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const STREAM_STATUS_LABELS: Record<SseStatus, string> = {
  idle: "Idle",
  connecting: "Connecting",
  open: "Live",
  reconnecting: "Reconnecting",
  paused: "Paused",
  closed: "Disconnected",
};

export function describeConnection(
  online: boolean,
  streamStatus: SseStatus,
): { tone: "online" | "offline" | "paused" | "reconnecting"; text: string } {
  if (!online) {
    return {
      tone: "offline",
      text: "Offline. Live updates are paused and will reconnect when you are back online.",
    };
  }
  switch (streamStatus) {
    case "open":
      return { tone: "online", text: "Live. Updates are streaming." };
    case "connecting":
      return { tone: "online", text: "Connecting to live updates." };
    case "reconnecting":
      return { tone: "reconnecting", text: "Reconnecting to live updates." };
    case "paused":
      return { tone: "paused", text: "Paused while the app is in the background." };
    case "closed":
      return { tone: "offline", text: "Disconnected from live updates." };
    case "idle":
    default:
      return { tone: "paused", text: "Live updates are idle." };
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDelta(additions: number | undefined, deletions: number | undefined): string {
  if (additions === undefined && deletions === undefined) return "";
  return `+${additions ?? 0} -${deletions ?? 0}`;
}

export function renderRunList(
  container: HTMLElement,
  state: RunListViewState,
  handlers: RunListHandlers = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();

  const section = el(doc, "section", "m4-runs");
  section.setAttribute("aria-label", "Runs");

  const header = el(doc, "div", "m4-section-header");
  header.appendChild(el(doc, "h2", "m4-section-title", "Runs"));
  const streamLabel = el(
    doc,
    "span",
    "m4-stream-state",
    STREAM_STATUS_LABELS[state.streamStatus],
  );
  streamLabel.setAttribute("role", "status");
  streamLabel.setAttribute("aria-live", "polite");
  header.appendChild(streamLabel);
  section.appendChild(header);

  if (state.runs.length === 0) {
    const empty = el(doc, "p", "m4-empty", "No runs yet.");
    empty.setAttribute("role", "note");
    section.appendChild(empty);
  } else {
    const list = el(doc, "ul", "m4-run-list");
    list.setAttribute("role", "list");
    for (const run of state.runs) {
      const item = el(doc, "li", "m4-run-row");
      const button = el(doc, "button", "m4-run-item");
      button.type = "button";
      const statusLabel = RUN_STATUS_LABELS[run.status] ?? run.status;
      button.setAttribute(
        "aria-label",
        `Open run ${run.title}, status ${statusLabel}`,
      );
      if (state.selectedRunId === run.id) {
        button.setAttribute("aria-current", "true");
        button.classList.add("m4-run-item--selected");
      }

      const title = el(doc, "span", "m4-run-title", run.title);
      const status = el(
        doc,
        "span",
        `m4-status m4-status--${run.status}`,
        statusLabel,
      );
      const meta = el(doc, "span", "m4-run-meta");
      const parts: string[] = [];
      if (run.branch) parts.push(run.branch);
      const delta = formatDelta(run.additions, run.deletions);
      if (delta) parts.push(delta);
      if (run.updatedAt) parts.push(run.updatedAt);
      meta.textContent = parts.join(" · ");

      button.append(title, status, meta);
      button.addEventListener("click", () => handlers.onSelectRun?.(run.id));
      item.appendChild(button);
      list.appendChild(item);
    }
    section.appendChild(list);
  }

  if (handlers.onRetry && (!state.online || state.streamStatus === "closed")) {
    const retry = el(doc, "button", "m4-retry", "Retry connection");
    retry.type = "button";
    retry.setAttribute("aria-label", "Retry live connection");
    retry.addEventListener("click", () => handlers.onRetry?.());
    section.appendChild(retry);
  }

  container.appendChild(section);
}

function renderDiffLine(doc: Document, line: DiffLine): HTMLElement {
  const row = el(doc, "div", `m4-diff-line m4-diff-line--${line.kind}`);
  row.setAttribute("role", "listitem");
  const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "meta" ? "" : " ";
  const marker = el(doc, "span", "m4-diff-prefix", prefix);
  marker.setAttribute("aria-hidden", "true");
  const text = el(doc, "span", "m4-diff-text", line.text);
  if (line.kind === "add" || line.kind === "del") {
    const lineNumber = line.kind === "add" ? line.newLine : line.oldLine;
    const kindLabel = line.kind === "add" ? "Added" : "Removed";
    row.setAttribute(
      "aria-label",
      `${kindLabel} line${lineNumber !== undefined ? ` ${lineNumber}` : ""}: ${line.text}`,
    );
  }
  row.append(marker, text);
  return row;
}

export function renderDiffReview(
  container: HTMLElement,
  files: readonly DiffFile[],
  options: DiffReviewOptions = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const summary = summarizeDiff(files);

  const section = el(doc, "section", "m4-diff");
  section.setAttribute("aria-label", "Diff review");

  const header = el(doc, "div", "m4-section-header");
  header.appendChild(el(doc, "h2", "m4-section-title", "Diff review"));
  const counts = el(
    doc,
    "span",
    "m4-diff-summary",
    `${summary.files} file${summary.files === 1 ? "" : "s"}, +${summary.additions} -${summary.deletions}`,
  );
  counts.setAttribute("aria-label", `Diff summary: ${summary.files} files, ${summary.additions} additions, ${summary.deletions} deletions`);
  header.appendChild(counts);
  section.appendChild(header);

  if (files.length === 0) {
    const empty = el(doc, "p", "m4-empty", "No changes to review.");
    empty.setAttribute("role", "note");
    section.appendChild(empty);
  } else {
    if (files.length > 1) {
      const nav = el(doc, "nav", "m4-file-nav");
      nav.setAttribute("aria-label", "Changed files");
      for (const file of files) {
        const chip = el(doc, "button", "m4-file-chip", file.path);
        chip.type = "button";
        chip.setAttribute(
          "aria-label",
          `Jump to ${file.path}, ${file.status}, +${file.additions} -${file.deletions}`,
        );
        if (options.selectedPath === file.path) {
          chip.setAttribute("aria-current", "true");
          chip.classList.add("m4-file-chip--selected");
        }
        chip.addEventListener("click", () => options.onSelectFile?.(file.path));
        nav.appendChild(chip);
      }
      section.appendChild(nav);
    }

    for (const file of files) {
      const article = el(doc, "article", "m4-diff-file");
      article.setAttribute("aria-label", `Diff for ${file.path}`);
      if (options.selectedPath === file.path) {
        article.classList.add("m4-diff-file--selected");
      }
      const fileHeader = el(doc, "div", "m4-diff-file-header");
      fileHeader.appendChild(el(doc, "h3", "m4-diff-path", file.path));
      const status = el(doc, "span", "m4-diff-file-status", file.status);
      const delta = el(
        doc,
        "span",
        "m4-diff-file-counts",
        `+${file.additions} -${file.deletions}`,
      );
      fileHeader.append(status, delta);
      article.appendChild(fileHeader);

      if (file.oldPath && file.oldPath !== file.path) {
        article.appendChild(
          el(doc, "p", "m4-diff-rename", `Renamed from ${file.oldPath}`),
        );
      }

      if (file.binary) {
        article.appendChild(el(doc, "p", "m4-diff-binary", "Binary file changed."));
      } else if (file.hunks.length === 0) {
        article.appendChild(el(doc, "p", "m4-diff-binary", "No textual hunks."));
      } else {
        for (const hunk of file.hunks) {
          const hunkNode = el(doc, "div", "m4-hunk");
          hunkNode.appendChild(el(doc, "div", "m4-hunk-header", hunk.header));
          const scroller = el(doc, "div", "m4-diff-scroll");
          scroller.setAttribute("tabindex", "0");
          scroller.setAttribute("role", "group");
          scroller.setAttribute("aria-label", `Diff lines for ${file.path}`);
          const lines = el(doc, "div", "m4-diff-lines");
          lines.setAttribute("role", "list");
          for (const line of hunk.lines) {
            lines.appendChild(renderDiffLine(doc, line));
          }
          scroller.appendChild(lines);
          hunkNode.appendChild(scroller);
          article.appendChild(hunkNode);
        }
      }
      section.appendChild(article);
    }
  }

  container.appendChild(section);
}

export function renderConnectionBanner(
  container: HTMLElement,
  online: boolean,
  streamStatus: SseStatus,
  handlers: RunListHandlers = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const { tone, text } = describeConnection(online, streamStatus);
  const banner = el(doc, "div", `m4-banner m4-banner--${tone}`, text);
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  banner.setAttribute("aria-atomic", "true");
  if (tone === "offline" || tone === "reconnecting") {
    banner.setAttribute("data-offline", tone === "offline" ? "true" : "false");
  }
  if (handlers.onRetry && (tone === "offline" || tone === "reconnecting")) {
    const retry = el(doc, "button", "m4-retry", "Retry");
    retry.type = "button";
    retry.setAttribute("aria-label", "Retry live connection");
    retry.addEventListener("click", () => handlers.onRetry?.());
    banner.appendChild(retry);
  }
  container.appendChild(banner);
}

export function renderMobileShell(
  container: HTMLElement,
  state: MobileShellState,
  handlers: MobileShellHandlers = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();
  const main = el(doc, "main", "m4-app");
  main.setAttribute("aria-label", "Dirgha mobile");

  const bannerHost = el(doc, "div", "m4-banner-host");
  renderConnectionBanner(bannerHost, state.online, state.streamStatus, handlers);
  main.appendChild(bannerHost);

  if (state.stale && state.online) {
    const stale = el(doc, "p", "m4-stale", "Showing cached runs. Live updates are syncing.");
    stale.setAttribute("role", "note");
    main.appendChild(stale);
  }

  const runsHost = el(doc, "div", "m4-runs-host");
  renderRunList(runsHost, state, handlers);
  main.appendChild(runsHost);

  const diffHost = el(doc, "div", "m4-diff-host");
  renderDiffReview(diffHost, state.diffFiles ?? [], {
    selectedPath: state.selectedDiffPath,
    onSelectFile: handlers.onSelectFile,
  });
  main.appendChild(diffHost);

  container.appendChild(main);
}

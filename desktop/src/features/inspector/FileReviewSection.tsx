import { useMemo } from "react";
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Diff } from "react-diff-view";
import type { FileData } from "react-diff-view";

import type { FileDiff } from "../../generated/app-server";
import { HunkWidget } from "./HunkWidget";
import { InspectorEmpty } from "./InspectorEmpty";
import {
  DEFAULT_CONTEXT_LINES,
  diffTypeFor,
  hunkOnlyMeta,
  type DiffViewMode,
} from "./reviewModel";
import {
  MAX_CONTEXT_LINES,
  hunkChangeKey,
  parseUnifiedFile,
  toUnifiedDiff,
} from "./unifiedDiff";
import styles from "./HunkReview.module.css";

interface FileReviewSectionProps {
  file: FileDiff;
  viewMode: DiffViewMode;
  darkMode: boolean;
  collapsed: boolean;
  onToggleCollapsed(path: string): void;
  actionDisabled: boolean;
  busyHunk: { path: string; index: number } | null;
  onHunkAction(
    file: FileDiff,
    hunkIndex: number,
    action: "accept" | "reject",
  ): void;
  onHunkFocus(path: string, hunkIndex: number): void;
  onFileFocus(path: string): void;
  onOpenFile(path: string): void;
  onDiscardFile(path: string, revision: string): void;
  expandedData: FileData | null;
  contextLevel: number;
  contextBusy: boolean;
  contextTruncated: boolean;
  onShowMoreContext(file: FileDiff): void;
  onHeaderRef(path: string, element: HTMLButtonElement | null): void;
}

/**
 * One changed file in the multibuffer review surface: sticky header with
 * collapse and file actions, then the parsed diff with per-hunk widgets.
 */
export function FileReviewSection({
  file,
  viewMode,
  darkMode,
  collapsed,
  onToggleCollapsed,
  actionDisabled,
  busyHunk,
  onHunkAction,
  onHunkFocus,
  onFileFocus,
  onOpenFile,
  onDiscardFile,
  expandedData,
  contextLevel,
  contextBusy,
  contextTruncated,
  onShowMoreContext,
  onHeaderRef,
}: FileReviewSectionProps) {
  const { t } = useTranslation();
  const bodyId = `review-file-${file.path.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const baseParsed = useMemo(
    () => parseUnifiedFile(toUnifiedDiff(file)),
    [file],
  );
  const parsedFile = expandedData ?? baseParsed;

  const widgets: Record<string, ReactNode> = {};
  const unmappedHunks: Array<{ hunkIndex: number; node: ReactNode }> = [];
  if (parsedFile) {
    const grouped = new Map<string, ReactNode[]>();
    file.hunks.forEach((hunk, hunkIndex) => {
      const onlyMeta = hunkOnlyMeta(file, hunkIndex);
      const busy =
        busyHunk?.path === file.path && busyHunk.index === hunkIndex;
      const disabled =
        actionDisabled ||
        onlyMeta ||
        file.binary ||
        file.status === "deleted";
      const node = (
        <HunkWidget
          key={`${file.path}-${hunkIndex}`}
          file={file}
          hunkIndex={hunkIndex}
          busy={busy}
          disabled={disabled}
          onAction={(action) => onHunkAction(file, hunkIndex, action)}
          onFocus={() => onHunkFocus(file.path, hunkIndex)}
        />
      );
      const key = hunkChangeKey(parsedFile.hunks, hunk);
      if (!key) {
        unmappedHunks.push({ hunkIndex, node });
        return;
      }
      const existing = grouped.get(key);
      if (existing) existing.push(node);
      else grouped.set(key, [node]);
    });
    for (const [key, nodes] of grouped) {
      widgets[key] =
        nodes.length === 1 ? nodes[0] : <>{nodes.map((node) => node)}</>;
    }
  }

  const contextDisabled =
    file.binary ||
    file.status === "deleted" ||
    file.hunks.length === 0 ||
    contextLevel >= MAX_CONTEXT_LINES ||
    contextBusy ||
    contextTruncated;
  const contextLabel =
    contextLevel >= MAX_CONTEXT_LINES
      ? t("inspector.review.fullContext", "Full context shown")
      : contextLevel >= 10
        ? t("inspector.review.showFullContext", "Show full context")
        : t("inspector.review.showMoreContext", "Show more context");
  const displayLevel =
    contextLevel >= MAX_CONTEXT_LINES ? DEFAULT_CONTEXT_LINES : contextLevel;

  return (
    <section
      className={styles.fileSection}
      data-file-path={file.path}
      data-collapsed={collapsed ? "true" : undefined}
      aria-label={t("inspector.review.fileSection", "Changes in {{path}}", {
        path: file.path,
      })}
    >
      <header className={styles.fileHeader} data-sticky-file-header="">
        <button
          ref={(element) => onHeaderRef(file.path, element)}
          type="button"
          className={styles.fileCollapse}
          data-file-header={file.path}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onFocus={() => onFileFocus(file.path)}
          onClick={() => onToggleCollapsed(file.path)}
        >
          {collapsed ? (
            <ChevronRight size={14} aria-hidden="true" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" />
          )}
          <span className={styles.filePath}>{file.path}</span>
          <span className={styles.fileMeta}>
            <span>{file.status}</span>
            <b>+{file.additions}</b> <i>−{file.deletions}</i>
          </span>
        </button>
        <div className={styles.reviewControls}>
          <button
            type="button"
            disabled={contextDisabled}
            onClick={() => onShowMoreContext(file)}
          >
            {contextBusy
              ? t("inspector.review.expanding", "Expanding…")
              : contextLabel}
          </button>
          <button
            type="button"
            disabled={file.binary || file.status === "deleted"}
            onClick={() => onOpenFile(file.path)}
          >
            {t("inspector.changes.openInEditor", "Open in editor")}
          </button>
          <button
            type="button"
            disabled={actionDisabled}
            onClick={() => onDiscardFile(file.path, file.revision)}
          >
            {t("inspector.changes.discardFile", "Discard file")}
          </button>
        </div>
      </header>
      {!collapsed ? (
        <div id={bodyId} className={styles.fileBody}>
          {unmappedHunks.length ? (
            <div className={styles.unmappedHunks}>
              {unmappedHunks.map(({ hunkIndex, node }) => (
                <div key={hunkIndex}>{node}</div>
              ))}
            </div>
          ) : null}
          {file.binary ? (
            <p className={styles.binaryNotice}>
              {t("inspector.changes.binary", "Binary file changed")}
            </p>
          ) : file.hunks.length === 0 ? (
            <InspectorEmpty
              label={t(
                "inspector.review.noHunks",
                "No textual hunks to review for this file.",
              )}
              compact
            />
          ) : parsedFile ? (
            <div
              className={styles.diffViewport}
              data-diff-theme={darkMode ? "dark" : "light"}
              data-context-level={displayLevel}
            >
              <Diff
                diffType={diffTypeFor(file)}
                viewType={viewMode}
                hunks={parsedFile.hunks}
                widgets={widgets}
                className={styles.reviewDiff}
              />
            </div>
          ) : (
            <InspectorEmpty
              label={t(
                "inspector.review.unavailable",
                "Diff preview is unavailable for this file.",
              )}
              compact
            />
          )}
        </div>
      ) : null}
    </section>
  );
}

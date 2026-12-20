import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Diff } from "react-diff-view";
import "react-diff-view/style/index.css";
import type { DiffType, FileData } from "react-diff-view";

import type { FileContent, FileDiff, Thread } from "../../generated/app-server";
import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { InspectorEmpty } from "./InspectorEmpty";
import styles from "./Inspector.module.css";
import {
  MAX_CONTEXT_LINES,
  expandContext,
  hunkChangeKey,
  parseUnifiedFile,
  reconstructOldContent,
  toUnifiedDiff,
} from "./unifiedDiff";

const VIEW_STORAGE_KEY = "dirgha.diffView.v1";
const SPLIT_MIN_WIDTH = 620;
const DEFAULT_CONTEXT = 3;

type DiffViewMode = "split" | "unified";

interface HunkReviewProps {
  thread: Thread | null;
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): void;
  onDiscardFile(path: string, revision: string): Promise<void>;
}

function readStoredView(): DiffViewMode | null {
  try {
    const value = localStorage.getItem(VIEW_STORAGE_KEY);
    return value === "split" || value === "unified" ? value : null;
  } catch {
    return null;
  }
}

function diffTypeFor(file: FileDiff): DiffType {
  if (file.status === "added" || file.status === "untracked") return "add";
  if (file.status === "deleted") return "delete";
  if (file.status === "renamed") return "rename";
  if (file.status === "copied") return "copy";
  return "modify";
}

function hunkOnlyMeta(file: FileDiff, hunkIndex: number): boolean {
  const hunk = file.hunks[hunkIndex];
  if (!hunk) return true;
  return hunk.lines.every((line) => line.kind === "meta");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function HunkReview({
  thread,
  trusted,
  hasActiveTurn,
  workbench,
  onOpenFile,
  onDiscardFile,
}: HunkReviewProps) {
  const { t } = useTranslation();
  const darkMode = useSystemDarkMode();
  const diffs = workbench.diffs;
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const selectedFile =
    diffs.find((file) => file.path === selectedPath) ?? diffs[0] ?? null;

  const rootRef = useRef<HTMLDivElement>(null);
  const fileButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const readCacheRef = useRef(new Map<string, FileContent>());

  const [storedView, setStoredView] = useState<DiffViewMode | null>(readStoredView);
  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window === "undefined" ? 1024 : window.innerWidth,
  );
  const viewMode: DiffViewMode =
    storedView ?? (containerWidth >= SPLIT_MIN_WIDTH ? "split" : "unified");

  const [focusedHunk, setFocusedHunk] = useState<number | null>(null);
  const [busyHunk, setBusyHunk] = useState<{
    path: string;
    index: number;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const [contextLevels, setContextLevels] = useState<Record<string, number>>({});
  const [expandedByPath, setExpandedByPath] = useState<
    Record<string, { revision: string; level: number; data: FileData }>
  >({});
  const [contextBusyPath, setContextBusyPath] = useState<string | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [truncatedByPath, setTruncatedByPath] = useState<Record<string, boolean>>(
    {},
  );

  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const update = (width: number) => {
      if (width > 0) setContainerWidth(width);
    };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(element);
    const rect = element.getBoundingClientRect?.();
    if (rect && rect.width > 0) update(rect.width);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    readCacheRef.current.clear();
    setExpandedByPath({});
    setContextLevels({});
    setTruncatedByPath({});
    setContextError(null);
    setFocusedHunk(null);
  }, [thread?.id]);

  useEffect(() => {
    if (workbench.error) setLiveStatus(workbench.error);
  }, [workbench.error]);

  const currentPath = selectedFile?.path ?? null;
  const currentRevision = selectedFile?.revision ?? null;
  useEffect(() => {
    if (!currentPath || !currentRevision) return;
    const expanded = expandedByPath[currentPath];
    if (expanded && expanded.revision !== currentRevision) {
      setExpandedByPath((current) => {
        const next = { ...current };
        delete next[currentPath];
        return next;
      });
      setContextLevels((current) => {
        const next = { ...current };
        delete next[currentPath];
        return next;
      });
    }
  }, [currentPath, currentRevision, expandedByPath]);

  const baseParsed = useMemo(
    () => (selectedFile ? parseUnifiedFile(toUnifiedDiff(selectedFile)) : null),
    [selectedFile],
  );
  const expanded =
    selectedFile && expandedByPath[selectedFile.path]?.revision === selectedFile.revision
      ? expandedByPath[selectedFile.path]
      : null;
  const parsedFile = expanded?.data ?? baseParsed;
  const contextLevel = selectedFile
    ? (contextLevels[selectedFile.path] ?? DEFAULT_CONTEXT)
    : DEFAULT_CONTEXT;

  const actionDisabled = Boolean(
    !trusted ||
      hasActiveTurn ||
      workbench.loading ||
      selectedFile?.binary ||
      selectedFile?.status === "deleted",
  );

  const runHunkAction = useCallback(
    async (
      file: FileDiff,
      hunkIndex: number,
      action: "accept" | "reject",
    ) => {
      if (!file.hunks[hunkIndex] || hunkOnlyMeta(file, hunkIndex)) return;
      if (actionDisabled || busyHunk) return;
      setBusyHunk({ path: file.path, index: hunkIndex });
      setLiveStatus(
        t(
          action === "accept"
            ? "inspector.review.accepting"
            : "inspector.review.rejecting",
          action === "accept"
            ? "Accepting hunk {{index}}…"
            : "Rejecting hunk {{index}}…",
          { index: hunkIndex + 1 },
        ),
      );
      try {
        await workbench.applyHunk(file, hunkIndex, action);
        setLiveStatus(
          t(
            action === "accept"
              ? "inspector.review.accepted"
              : "inspector.review.rejected",
            action === "accept"
              ? "Hunk {{index}} accepted"
              : "Hunk {{index}} rejected",
            { index: hunkIndex + 1 },
          ),
        );
      } catch (error) {
        setLiveStatus(errorMessage(error));
      } finally {
        setBusyHunk(null);
      }
    },
    [actionDisabled, busyHunk, t, workbench],
  );

  const selectFile = useCallback((path: string) => {
    setSelectedPath(path);
    setFocusedHunk(null);
  }, []);

  const handleFileKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = diffs[Math.max(0, Math.min(diffs.length - 1, index + delta))];
      if (next) fileButtonRefs.current.get(next.path)?.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const file = diffs[index];
      if (file) selectFile(file.path);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        typeof document !== "undefined" &&
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]',
        )
      ) {
        return;
      }
      const file = selectedFile;
      if (!file) return;
      const key = event.key;
      if (key === "j" || key === "k") {
        if (!file.hunks.length) return;
        event.preventDefault();
        const next =
          key === "j"
            ? focusedHunk === null
              ? 0
              : Math.min(file.hunks.length - 1, focusedHunk + 1)
            : focusedHunk === null
              ? 0
              : Math.max(0, focusedHunk - 1);
        setFocusedHunk(next);
        rootRef.current
          ?.querySelector<HTMLElement>(`[data-hunk-widget="${next}"]`)
          ?.focus();
        return;
      }
      if (key === "a" || key === "r") {
        const index = focusedHunk ?? 0;
        if (!file.hunks[index]) return;
        event.preventDefault();
        void runHunkAction(file, index, key === "a" ? "accept" : "reject");
        return;
      }
      if (key === "[" || key === "]") {
        const currentIndex = diffs.findIndex((item) => item.path === file.path);
        const nextIndex =
          key === "]"
            ? Math.min(diffs.length - 1, Math.max(0, currentIndex + 1))
            : Math.max(0, currentIndex - 1);
        const next = diffs[nextIndex];
        if (!next) return;
        event.preventDefault();
        selectFile(next.path);
        fileButtonRefs.current.get(next.path)?.focus();
        return;
      }
      if (key === "Escape") {
        event.preventDefault();
        fileButtonRefs.current.get(file.path)?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [diffs, focusedHunk, runHunkAction, selectFile, selectedFile]);

  const chooseView = (mode: DiffViewMode) => {
    setStoredView(mode);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, mode);
    } catch {
      // The choice still applies for this session.
    }
  };

  const showMoreContext = async () => {
    if (!selectedFile) return;
    if (
      selectedFile.binary ||
      selectedFile.status === "deleted" ||
      selectedFile.hunks.length === 0 ||
      contextLevel >= MAX_CONTEXT_LINES ||
      contextBusyPath !== null ||
      truncatedByPath[selectedFile.path]
    ) {
      return;
    }
    const file = selectedFile;
    const nextLevel = contextLevel < 10 ? 10 : MAX_CONTEXT_LINES;
    setContextBusyPath(file.path);
    setContextError(null);
    try {
      const cacheKey = `${file.path}:${file.revision}`;
      let read = readCacheRef.current.get(cacheKey);
      if (!read) {
        read = await workbench.readFileForContext(file.path);
        readCacheRef.current.set(cacheKey, read);
      }
      if (read.truncated) {
        setTruncatedByPath((current) => ({ ...current, [file.path]: true }));
        const message = t(
          "inspector.review.contextTruncated",
          "This file is too large to expand context.",
        );
        setContextError(message);
        setLiveStatus(message);
        return;
      }
      const oldContent = reconstructOldContent(file, read.content);
      const data = expandContext(
        file,
        read.content,
        oldContent,
        nextLevel,
        read.truncated,
      );
      if (!data) {
        const message = t(
          "inspector.review.contextFailed",
          "Could not expand context for this file.",
        );
        setContextError(message);
        setLiveStatus(message);
        return;
      }
      setExpandedByPath((current) => ({
        ...current,
        [file.path]: { revision: file.revision, level: nextLevel, data },
      }));
      setContextLevels((current) => ({
        ...current,
        [file.path]: nextLevel,
      }));
      setLiveStatus(
        t(
          "inspector.review.contextExpanded",
          "Context expanded to {{lines}} lines",
          { lines: nextLevel },
        ),
      );
    } catch (error) {
      const message = errorMessage(error);
      setContextError(message);
      setLiveStatus(message);
    } finally {
      setContextBusyPath(null);
    }
  };

  const renderHunkWidget = (file: FileDiff, hunkIndex: number): ReactNode => {
    const hunk = file.hunks[hunkIndex];
    if (!hunk) return null;
    const onlyMeta = hunkOnlyMeta(file, hunkIndex);
    const busy = busyHunk?.path === file.path && busyHunk.index === hunkIndex;
    const disabled = actionDisabled || onlyMeta || busy;
    const range = `−${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines}`;
    const heading = hunk.heading ? ` ${hunk.heading}` : "";
    return (
      <div
        key={`hunk-${hunkIndex}`}
        className={styles.hunkWidget}
        data-hunk-index={hunkIndex}
        data-hunk-widget={hunkIndex}
        tabIndex={0}
        role="group"
        aria-label={t(
          "inspector.review.hunkLabel",
          "Hunk {{index}} ({{range}})",
          { index: hunkIndex + 1, range },
        )}
        onFocus={() => setFocusedHunk(hunkIndex)}
      >
        <span className={styles.hunkRange}>{`@@ ${range} @@${heading}`}</span>
        <div className={styles.hunkActions}>
          <button
            type="button"
            data-hunk-index={hunkIndex}
            data-hunk-action="accept"
            disabled={disabled}
            aria-label={t(
              "inspector.review.acceptHunkLabel",
              "Accept hunk {{index}} ({{range}})",
              { index: hunkIndex + 1, range },
            )}
            onClick={(event) => {
              event.stopPropagation();
              void runHunkAction(file, hunkIndex, "accept");
            }}
          >
            {busy
              ? t("inspector.review.working", "Working…")
              : t("inspector.review.acceptHunk", "Accept hunk")}
          </button>
          <button
            type="button"
            data-hunk-index={hunkIndex}
            data-hunk-action="reject"
            disabled={disabled}
            aria-label={t(
              "inspector.review.rejectHunkLabel",
              "Reject hunk {{index}} ({{range}})",
              { index: hunkIndex + 1, range },
            )}
            onClick={(event) => {
              event.stopPropagation();
              void runHunkAction(file, hunkIndex, "reject");
            }}
          >
            {busy
              ? t("inspector.review.working", "Working…")
              : t("inspector.review.rejectHunk", "Reject hunk")}
          </button>
        </div>
      </div>
    );
  };

  const widgets: Record<string, ReactNode> = {};
  const unmappedHunks: Array<{ hunkIndex: number; node: ReactNode }> = [];
  if (selectedFile && parsedFile) {
    const grouped = new Map<string, ReactNode[]>();
    selectedFile.hunks.forEach((hunk, hunkIndex) => {
      const node = renderHunkWidget(selectedFile, hunkIndex);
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

  const contextDisabled = Boolean(
    !selectedFile ||
      selectedFile.binary ||
      selectedFile.status === "deleted" ||
      selectedFile.hunks.length === 0 ||
      contextLevel >= MAX_CONTEXT_LINES ||
      contextBusyPath !== null ||
      (selectedFile && truncatedByPath[selectedFile.path]),
  );
  const contextLabel =
    contextLevel >= MAX_CONTEXT_LINES
      ? t("inspector.review.fullContext", "Full context shown")
      : contextLevel >= 10
        ? t("inspector.review.showFullContext", "Show full context")
        : t("inspector.review.showMoreContext", "Show more context");

  return (
    <div className={styles.reviewShell} ref={rootRef}>
      <div className={styles.reviewBody}>
        <nav
          className={styles.fileList}
          aria-label={t("inspector.review.changedFiles", "Changed files")}
        >
          {diffs.map((file, index) => {
            const selected = selectedFile?.path === file.path;
            return (
              <button
                key={file.path}
                ref={(element) => {
                  if (element) fileButtonRefs.current.set(file.path, element);
                  else fileButtonRefs.current.delete(file.path);
                }}
                type="button"
                className={styles.fileListItem}
                data-selected={selected ? "true" : undefined}
                aria-current={selected ? "true" : undefined}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectFile(file.path)}
                onKeyDown={(event) => handleFileKeyDown(event, index)}
              >
                <span className={styles.filePath}>{file.path}</span>
                <span className={styles.fileMeta}>
                  <span>{file.status}</span>
                  <b>+{file.additions}</b>{" "}
                  <i>−{file.deletions}</i>
                </span>
              </button>
            );
          })}
        </nav>
        <section
          className={styles.reviewPane}
          aria-label={t("inspector.review.pane", "Diff review")}
        >
          {!selectedFile ? (
            <InspectorEmpty
              label={t(
                "inspector.review.selectFile",
                "Select a changed file to review.",
              )}
              compact
            />
          ) : (
            <>
              <header className={styles.reviewHeader}>
                <div className={styles.reviewTitle}>
                  <strong title={selectedFile.path}>{selectedFile.path}</strong>
                  <span>
                    <b>+{selectedFile.additions}</b>{" "}
                    <i>−{selectedFile.deletions}</i>
                  </span>
                </div>
                <div className={styles.reviewControls}>
                  <div
                    className={styles.viewToggle}
                    role="group"
                    aria-label={t("inspector.review.view", "Diff view")}
                  >
                    <button
                      type="button"
                      aria-pressed={viewMode === "split"}
                      onClick={() => chooseView("split")}
                    >
                      {t("inspector.review.split", "Split")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={viewMode === "unified"}
                      onClick={() => chooseView("unified")}
                    >
                      {t("inspector.review.unified", "Unified")}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={contextDisabled}
                    onClick={() => void showMoreContext()}
                  >
                    {contextBusyPath === selectedFile.path
                      ? t("inspector.review.expanding", "Expanding…")
                      : contextLabel}
                  </button>
                  <button
                    type="button"
                    disabled={
                      selectedFile.binary || selectedFile.status === "deleted"
                    }
                    onClick={() => onOpenFile(selectedFile.path)}
                  >
                    {t("inspector.changes.openInEditor", "Open in editor")}
                  </button>
                  <button
                    type="button"
                    disabled={!trusted || hasActiveTurn || workbench.loading}
                    onClick={() =>
                      void onDiscardFile(
                        selectedFile.path,
                        selectedFile.revision,
                      )
                    }
                  >
                    {t("inspector.changes.discardFile", "Discard file")}
                  </button>
                </div>
              </header>
              {contextError ? (
                <p role="alert" className={styles.contextError}>
                  {contextError}
                </p>
              ) : null}
              {unmappedHunks.length ? (
                <div className={styles.unmappedHunks}>
                  {unmappedHunks.map(({ hunkIndex, node }) => (
                    <div key={hunkIndex}>{node}</div>
                  ))}
                </div>
              ) : null}
              {selectedFile.binary ? (
                <p className={styles.binaryNotice}>
                  {t("inspector.changes.binary", "Binary file changed")}
                </p>
              ) : selectedFile.hunks.length === 0 ? (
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
                >
                  <Diff
                    diffType={diffTypeFor(selectedFile)}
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
            </>
          )}
        </section>
      </div>
      <p role="status" aria-live="polite" className={styles.reviewStatus}>
        {liveStatus}
      </p>
    </div>
  );
}

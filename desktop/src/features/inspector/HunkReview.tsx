import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { FileDiff, Thread } from "../../generated/app-server";
import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { FileReviewSection } from "./FileReviewSection";
import {
  DEFAULT_CONTEXT_LINES,
  SPLIT_MIN_WIDTH,
  changeKey,
  errorMessage,
  hunkOnlyMeta,
  listReviewableChanges,
  readStoredDiffView,
  writeStoredDiffView,
  type DiffViewMode,
} from "./reviewModel";
import { useReviewContext } from "./useReviewContext";
import { useReviewKeyboard } from "./useReviewKeyboard";
import styles from "./HunkReview.module.css";

interface HunkReviewProps {
  thread: Thread | null;
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): void;
  onDiscardFile(path: string, revision: string): Promise<void>;
}

/**
 * Multibuffer review surface: every changed file in one scrollable view with
 * sticky headers, collapsible sections, persisted split/unified preference,
 * per-hunk accept/reject and global keyboard navigation across changes.
 */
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

  const rootRef = useRef<HTMLDivElement>(null);
  const headerRefs = useRef(new Map<string, HTMLButtonElement>());

  const [storedView, setStoredView] = useState<DiffViewMode | null>(
    readStoredDiffView,
  );
  const [containerWidth, setContainerWidth] = useState(() =>
    typeof window === "undefined" ? 1024 : window.innerWidth,
  );
  const viewMode: DiffViewMode =
    storedView ?? (containerWidth >= SPLIT_MIN_WIDTH ? "split" : "unified");

  const [focusedChange, setFocusedChange] = useState<string | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [busyHunk, setBusyHunk] = useState<{
    path: string;
    index: number;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState("");
  const [collapsedPaths, setCollapsedPaths] = useState<Record<string, boolean>>(
    {},
  );

  const changes = useMemo(() => listReviewableChanges(diffs), [diffs]);
  const fileByPath = useMemo(
    () => new Map(diffs.map((file) => [file.path, file])),
    [diffs],
  );
  const activeFilePath =
    (activeFile && fileByPath.has(activeFile) ? activeFile : null) ??
    focusedChange?.slice(0, focusedChange.lastIndexOf(":")) ??
    diffs[0]?.path ??
    null;

  const {
    expandedByPath,
    contextBusyPath,
    contextError,
    truncatedByPath,
    showMoreContext,
  } = useReviewContext(workbench, thread?.id ?? null, diffs, setLiveStatus);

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
    setFocusedChange(null);
    setActiveFile(null);
    setCollapsedPaths({});
    setLiveStatus("");
  }, [thread?.id]);

  useEffect(() => {
    if (workbench.error) setLiveStatus(workbench.error);
  }, [workbench.error]);

  const toggleCollapsed = useCallback((path: string) => {
    setCollapsedPaths((current) => ({ ...current, [path]: !current[path] }));
  }, []);

  const chooseView = useCallback((mode: DiffViewMode) => {
    // Switching view rebuilds the diff table, which remounts every hunk
    // widget and drops focus to <body>. When the reviewer was on a change,
    // put focus back on it so keyboard review keeps its place; when the toggle
    // itself was focused it keeps focus, so repeated activation still works.
    const active = document.activeElement;
    const focusedHunkKey =
      active instanceof HTMLElement && rootRef.current?.contains(active)
        ? active.getAttribute("data-hunk-key")
        : null;
    setStoredView(mode);
    writeStoredDiffView(mode);
    if (focusedHunkKey) setPendingFocus(focusedHunkKey);
  }, []);

  const focusChange = useCallback(
    (key: string) => {
      const entry = changes.find((candidate) => candidate.key === key);
      if (!entry) return;
      setCollapsedPaths((current) =>
        current[entry.path] ? { ...current, [entry.path]: false } : current,
      );
      setActiveFile(entry.path);
      setFocusedChange(entry.key);
      setPendingFocus(entry.key);
    },
    [changes],
  );

  const moveChange = useCallback(
    (direction: 1 | -1) => {
      if (changes.length === 0) return;
      const currentIndex = focusedChange
        ? changes.findIndex((candidate) => candidate.key === focusedChange)
        : -1;
      const nextIndex =
        currentIndex === -1
          ? direction > 0
            ? 0
            : changes.length - 1
          : (currentIndex + direction + changes.length) % changes.length;
      focusChange(changes[nextIndex].key);
    },
    [changes, focusChange, focusedChange],
  );

  const moveFile = useCallback(
    (direction: 1 | -1) => {
      if (diffs.length === 0) return;
      const currentIndex = activeFilePath
        ? diffs.findIndex((file) => file.path === activeFilePath)
        : -1;
      const nextIndex =
        currentIndex === -1
          ? direction > 0
            ? 0
            : diffs.length - 1
          : (currentIndex + direction + diffs.length) % diffs.length;
      const next = diffs[nextIndex];
      setActiveFile(next.path);
      setFocusedChange(null);
      headerRefs.current.get(next.path)?.focus();
    },
    [activeFilePath, diffs],
  );

  const focusActiveHeader = useCallback(() => {
    if (activeFilePath) headerRefs.current.get(activeFilePath)?.focus();
  }, [activeFilePath]);

  useEffect(() => {
    if (!pendingFocus) return;
    const root = rootRef.current;
    if (!root) return;
    const element = Array.from(
      root.querySelectorAll<HTMLElement>("[data-hunk-key]"),
    ).find((candidate) => candidate.getAttribute("data-hunk-key") === pendingFocus);
    if (!element) return;
    element.focus();
    if (typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "center" });
    }
    setPendingFocus(null);
  }, [pendingFocus, collapsedPaths, viewMode, expandedByPath]);

  const runHunkAction = useCallback(
    async (
      file: FileDiff,
      hunkIndex: number,
      action: "accept" | "reject",
    ) => {
      if (!file.hunks[hunkIndex] || hunkOnlyMeta(file, hunkIndex)) return;
      if (
        !trusted ||
        hasActiveTurn ||
        workbench.loading ||
        busyHunk ||
        file.binary ||
        file.status === "deleted"
      ) {
        return;
      }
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
    [busyHunk, hasActiveTurn, t, trusted, workbench],
  );

  useReviewKeyboard({
    changes,
    focusedChange,
    activeFilePath,
    fileByPath,
    moveChange,
    moveFile,
    runHunkAction,
    toggleCollapsed,
    focusActiveHeader,
  });

  const handleHunkFocus = useCallback((path: string, hunkIndex: number) => {
    setActiveFile(path);
    setFocusedChange(changeKey(path, hunkIndex));
  }, []);
  const handleFileFocus = useCallback((path: string) => {
    setActiveFile(path);
  }, []);
  const handleHeaderRef = useCallback(
    (path: string, element: HTMLButtonElement | null) => {
      if (element) headerRefs.current.set(path, element);
      else headerRefs.current.delete(path);
    },
    [],
  );
  const actionDisabled = !trusted || hasActiveTurn || workbench.loading;

  return (
    <div className={styles.reviewShell} ref={rootRef}>
      <div className={styles.reviewToolbar}>
        <span className={styles.reviewSummary}>
          {t(
            "inspector.review.summary",
            "{{files}} files · {{changes}} changes",
            { files: diffs.length, changes: changes.length },
          )}
        </span>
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
            disabled={changes.length === 0}
            onClick={() => moveChange(-1)}
          >
            {t("inspector.review.previousChange", "Previous change")}
          </button>
          <button
            type="button"
            disabled={changes.length === 0}
            onClick={() => moveChange(1)}
          >
            {t("inspector.review.nextChange", "Next change")}
          </button>
        </div>
      </div>
      {contextError ? (
        <p role="alert" className={styles.contextError}>
          {contextError}
        </p>
      ) : null}
      <div
        className={styles.reviewScroll}
        aria-label={t("inspector.review.pane", "Diff review")}
        role="region"
      >
        {diffs.map((file) => {
          const expanded = expandedByPath[file.path];
          const matchesRevision =
            expanded && expanded.revision === file.revision;
          return (
            <FileReviewSection
              key={file.path}
              file={file}
              viewMode={viewMode}
              darkMode={darkMode}
              collapsed={Boolean(collapsedPaths[file.path])}
              onToggleCollapsed={toggleCollapsed}
              actionDisabled={actionDisabled}
              busyHunk={busyHunk}
              onHunkAction={(target, hunkIndex, action) =>
                void runHunkAction(target, hunkIndex, action)
              }
              onHunkFocus={handleHunkFocus}
              onFileFocus={handleFileFocus}
              onOpenFile={onOpenFile}
              onDiscardFile={(path, revision) =>
                void onDiscardFile(path, revision)
              }
              expandedData={matchesRevision ? expanded.data : null}
              contextLevel={
                matchesRevision ? expanded.level : DEFAULT_CONTEXT_LINES
              }
              contextBusy={contextBusyPath === file.path}
              contextTruncated={Boolean(truncatedByPath[file.path])}
              onShowMoreContext={(target) => void showMoreContext(target)}
              onHeaderRef={handleHeaderRef}
            />
          );
        })}
      </div>
      <p role="status" aria-live="polite" className={styles.reviewStatus}>
        {liveStatus}
      </p>
    </div>
  );
}

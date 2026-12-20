import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { FileContent, FileDiff } from "../../generated/app-server";
import type { FileData } from "react-diff-view";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { DEFAULT_CONTEXT_LINES, errorMessage } from "./reviewModel";
import {
  MAX_CONTEXT_LINES,
  expandContext,
  reconstructOldContent,
} from "./unifiedDiff";

export interface ExpandedFile {
  revision: string;
  level: number;
  data: FileData;
}

/** Per-file expanded diff context, dropped when a hunk action changes the file. */
export function useReviewContext(
  workbench: CodeWorkbenchController,
  threadId: string | null,
  diffs: readonly FileDiff[],
  onStatus: (status: string) => void,
) {
  const { t } = useTranslation();
  const readCacheRef = useRef(new Map<string, FileContent>());
  const [expandedByPath, setExpandedByPath] = useState<
    Record<string, ExpandedFile>
  >({});
  const [contextBusyPath, setContextBusyPath] = useState<string | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [truncatedByPath, setTruncatedByPath] = useState<Record<string, boolean>>(
    {},
  );

  useEffect(() => {
    readCacheRef.current.clear();
    setExpandedByPath({});
    setTruncatedByPath({});
    setContextError(null);
  }, [threadId]);

  useEffect(() => {
    setExpandedByPath((current) => {
      let changed = false;
      const next = { ...current };
      for (const file of diffs) {
        const entry = next[file.path];
        if (entry && entry.revision !== file.revision) {
          delete next[file.path];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [diffs]);

  const showMoreContext = useCallback(
    async (file: FileDiff) => {
      const expanded = expandedByPath[file.path];
      const currentLevel =
        expanded && expanded.revision === file.revision
          ? expanded.level
          : DEFAULT_CONTEXT_LINES;
      if (
        file.binary ||
        file.status === "deleted" ||
        file.hunks.length === 0 ||
        currentLevel >= MAX_CONTEXT_LINES ||
        contextBusyPath !== null ||
        truncatedByPath[file.path]
      ) {
        return;
      }
      const nextLevel = currentLevel < 10 ? 10 : MAX_CONTEXT_LINES;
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
          onStatus(message);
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
          onStatus(message);
          return;
        }
        setExpandedByPath((current) => ({
          ...current,
          [file.path]: { revision: file.revision, level: nextLevel, data },
        }));
        onStatus(
          t(
            "inspector.review.contextExpanded",
            "Context expanded to {{lines}} lines",
            { lines: nextLevel },
          ),
        );
      } catch (error) {
        const message = errorMessage(error);
        setContextError(message);
        onStatus(message);
      } finally {
        setContextBusyPath(null);
      }
    },
    [contextBusyPath, expandedByPath, onStatus, t, truncatedByPath, workbench],
  );

  return {
    expandedByPath,
    contextBusyPath,
    contextError,
    truncatedByPath,
    showMoreContext,
  };
}

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { SettingsSnapshot } from "../../generated/app-server";
import { applySuggestedEdit } from "../nextEdit/applyEdit";
import { NextEditGhost } from "../nextEdit/NextEditGhost";
import {
  candidateLocationsFromText,
  createDeterministicNextEditProvider,
  hunkFromTextEdit,
  pushRecentEdit,
} from "../nextEdit/provider";
import { readNextEditSettings } from "../nextEdit/settings";
import type { CursorContext, RecentEdit } from "../nextEdit/types";
import { useNextEdit, type NextEditConfig } from "../nextEdit/useNextEdit";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { InspectorEmpty } from "./InspectorEmpty";
import { languageFor } from "./inspectorFormat";
import styles from "./Inspector.module.css";

const LocalMonacoEditor = lazy(() => import("../workbench/LocalMonacoEditor"));

interface FilesPanelProps {
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  settings?: SettingsSnapshot | null;
  nextEdit?: NextEditConfig | null;
  onOpenFile(path: string): Promise<void>;
  onDownload?: (path: string) => Promise<void>;
}

export function FilesPanel({
  trusted,
  hasActiveTurn,
  workbench,
  settings,
  nextEdit,
  onOpenFile,
  onDownload,
}: FilesPanelProps) {
  const { t } = useTranslation();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const darkMode = useSystemDarkMode();
  const dirty = Boolean(
    workbench.file && workbench.draft !== workbench.file.content,
  );

  const nextEditSettings = useMemo(
    () => readNextEditSettings(settings),
    [settings],
  );
  const fallbackProvider = useMemo(
    () => createDeterministicNextEditProvider(),
    [],
  );
  const provider = nextEdit?.provider ?? fallbackProvider;
  const editorPath = workbench.file?.path ?? null;
  const nextEditEnabled = Boolean(
    nextEditSettings.enabled &&
      editorPath &&
      workbench.file &&
      !workbench.file.truncated &&
      trusted &&
      !hasActiveTurn,
  );
  const cursorRef = useRef<CursorContext | null>(null);
  const recentEditsRef = useRef<RecentEdit[]>([]);

  const {
    suggestion,
    latencyMs,
    requestPrediction,
    accept,
    dismiss,
    reset,
  } = useNextEdit({
    provider,
    enabled: nextEditEnabled,
    budgetMs: nextEditSettings.latencyBudgetMs,
    now: nextEdit?.now,
    timers: nextEdit?.timers,
    onAccept: (accepted) => {
      if (!workbench.file) return;
      workbench.setDraft(
        applySuggestedEdit(workbench.draft, accepted.edit),
      );
    },
  });

  useEffect(() => {
    recentEditsRef.current = [];
    cursorRef.current = null;
    reset();
  }, [editorPath, reset]);

  const handleEditorChange = (value: string | undefined) => {
    const next = value ?? "";
    const previous = workbench.draft;
    const file = workbench.file;
    workbench.setDraft(next);
    if (!nextEditEnabled || !file || next === previous) return;
    const hunk = hunkFromTextEdit(previous, next);
    if (!hunk) return;
    recentEditsRef.current = pushRecentEdit(recentEditsRef.current, {
      path: file.path,
      hunks: [hunk],
    });
    const lastChangedLine =
      hunk.newText.split("\n").pop() ?? "";
    const cursor: CursorContext =
      cursorRef.current && cursorRef.current.path === file.path
        ? cursorRef.current
        : {
            path: file.path,
            line: hunk.endLine,
            column: lastChangedLine.length + 1,
          };
    cursorRef.current = cursor;
    requestPrediction({
      recentEdits: recentEditsRef.current,
      cursor,
      candidates: candidateLocationsFromText(file.path, next),
    });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!suggestion) return;
    if (
      event.key === "Tab" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      accept();
    } else if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
    }
  };

  return (
    <div className={styles.filesView}>
      <div
        className={styles.fileTree}
        aria-label={t("inspector.files.label", "Workspace files")}
      >
        {workbench.entries.map((entry) => (
          <button
            key={entry.path}
            type="button"
            disabled={entry.kind !== "file"}
            onClick={() => void onOpenFile(entry.path)}
            style={{ paddingLeft: `${10 + (entry.path.split("/").length - 1) * 10}px` }}
          >
            <span aria-hidden="true">{entry.kind === "directory" ? "▾" : "·"}</span>
            {entry.name}
          </button>
        ))}
        {workbench.entriesTruncated ? (
          <p className={styles.treeNotice}>
            {t(
              "inspector.files.truncated",
              "File list limited to the first 750 entries.",
            )}
          </p>
        ) : null}
      </div>
      {workbench.file ? (
        <div
          className={styles.fileEditor}
          onKeyDownCapture={handleKeyDown}
        >
          <header>
            <span title={workbench.file.path}>{workbench.file.path}</span>
            <div>
              {nextEditEnabled ? (
                <small
                  className={styles.nextEditIndicator}
                  data-next-edit-indicator={
                    suggestion ? "suggestion" : "idle"
                  }
                >
                  {suggestion
                    ? t("inspector.files.nextEditReady", "Next edit ready")
                    : t("inspector.files.nextEditOn", "Next edit on")}
                </small>
              ) : null}
              {onDownload && <button type="button" onClick={() => {
                setDownloadError(null);
                void onDownload(workbench.file!.path).catch((error) => setDownloadError(String(error)));
              }}>{t("inspector.files.download", "Download")}</button>}
              {workbench.file.truncated ? (
                <small>
                  {t("inspector.files.truncatedReadOnly", "Truncated · read-only")}
                </small>
              ) : dirty ? (
                <small>{t("inspector.files.unsaved", "Unsaved")}</small>
              ) : null}
              <button
                type="button"
                onClick={() => void workbench.saveFile()}
                disabled={
                  !trusted ||
                  hasActiveTurn ||
                  workbench.file.truncated ||
                  !dirty ||
                  workbench.loading
                }
              >
                {t("inspector.files.save", "Save")}
              </button>
            </div>
          </header>
          {downloadError && <p role="alert">{downloadError}</p>}
          <div
            className={styles.editorSurface}
            data-next-edit-enabled={nextEditEnabled ? "true" : "false"}
          >
            <Suspense
              fallback={
                <div className={styles.editorLoading}>
                  {t("inspector.files.loadingEditor", "Loading editor…")}
                </div>
              }
            >
              <LocalMonacoEditor
                height="100%"
                language={languageFor(workbench.file.path)}
                value={workbench.draft}
                onChange={handleEditorChange}
                onCursorChange={(cursor) => {
                  if (!editorPath) return;
                  cursorRef.current = {
                    path: editorPath,
                    line: cursor.line,
                    column: cursor.column,
                  };
                }}
                theme={darkMode ? "vs-dark" : "vs-light"}
                options={{
                  minimap: { enabled: false },
                  readOnly:
                    !trusted || hasActiveTurn || workbench.file.truncated,
                  fontSize: 12,
                  lineHeight: 20,
                  renderLineHighlight: "line",
                  scrollBeyondLastLine: false,
                  wordWrap: "on",
                  automaticLayout: true,
                }}
              />
            </Suspense>
            {nextEditEnabled && suggestion ? (
              <NextEditGhost
                suggestion={suggestion}
                latencyMs={latencyMs}
                onAccept={accept}
                onDismiss={dismiss}
              />
            ) : null}
          </div>
          {hasActiveTurn ? (
            <p className={styles.editorNotice}>
              {t(
                "inspector.files.locked",
                "Editing is locked until the active Turn finishes.",
              )}
            </p>
          ) : null}
        </div>
      ) : (
        <InspectorEmpty
          label={t("inspector.files.empty", "Select a text file to inspect it.")}
        />
      )}
    </div>
  );
}

import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { editor as monacoEditor } from "monaco-editor";

import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { ClientRuntime } from "../../rpc/contracts";
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import {
  InlineChatHost,
  type InlineChatSurface,
} from "../workbench/inlineChat/InlineChatHost";
import { replaceRange } from "../workbench/inlineChat/lineDiff";
import { createRuntimeInlineEditAdapter } from "../workbench/inlineChat/runtimeInlineEditAdapter";
import { InspectorEmpty } from "./InspectorEmpty";
import { languageFor } from "./inspectorFormat";
import styles from "./Inspector.module.css";

const LocalMonacoEditor = lazy(() => import("../workbench/LocalMonacoEditor"));

interface FilesPanelProps {
  runtime: ClientRuntime;
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): Promise<void>;
  onDownload?: (path: string) => Promise<void>;
  /** Inline chat runs one ephemeral Session under this project. */
  projectId?: string | null;
  workspacePath?: string | null;
}

export function FilesPanel({
  runtime,
  trusted,
  hasActiveTurn,
  workbench,
  onOpenFile,
  onDownload,
  projectId = null,
  workspacePath = null,
}: FilesPanelProps) {
  const { t } = useTranslation();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const darkMode = useSystemDarkMode();
  const editorRef = useRef<monacoEditor.IStandaloneCodeEditor | null>(null);

  // The editor as a surface: inline chat reads the live Monaco document and
  // selection, and writes one edit on accept. Before Monaco mounts (or in a
  // host without it) the workbench draft is the document.
  const inlineSurface = useMemo<InlineChatSurface>(
    () => ({
      readDocument: () =>
        editorRef.current?.getModel()?.getValue() ?? workbench.draft,
      readSelection: () => {
        const editor = editorRef.current;
        const model = editor?.getModel();
        const selection = editor?.getSelection();
        if (!editor || !model || !selection || selection.isEmpty()) return null;
        return {
          start: model.getOffsetAt(selection.getStartPosition()),
          end: model.getOffsetAt(selection.getEndPosition()),
        };
      },
      readCursor: () => {
        const editor = editorRef.current;
        const model = editor?.getModel();
        const position = editor?.getPosition();
        if (!editor || !model || !position) return workbench.draft.length;
        return model.getOffsetAt(position);
      },
      readAnchor: () => {
        const editor = editorRef.current;
        const position =
          editor?.getSelection()?.getPosition() ?? editor?.getPosition();
        if (!editor || !position) return null;
        const visible = editor.getScrolledVisiblePosition(position);
        return visible ? { top: visible.top, left: visible.left } : null;
      },
      applyEdit: ({ range, text }) => {
        const editor = editorRef.current;
        const model = editor?.getModel();
        if (!editor || !model) {
          workbench.setDraft(
            replaceRange(workbench.draft, range.start, range.end, text),
          );
          return;
        }
        const start = model.getPositionAt(range.start);
        const end = model.getPositionAt(range.end);
        editor.executeEdits("inline-chat", [
          {
            range: {
              startLineNumber: start.lineNumber,
              startColumn: start.column,
              endLineNumber: end.lineNumber,
              endColumn: end.column,
            },
            text,
            forceMoveMarkers: true,
          },
        ]);
        editor.focus();
      },
      focus: () => editorRef.current?.focus(),
    }),
    [workbench],
  );

  const inlineAdapter = useMemo(
    () =>
      projectId
        ? createRuntimeInlineEditAdapter(runtime, {
            projectId,
            workspacePath,
          })
        : null,
    [projectId, runtime, workspacePath],
  );

  const dirty = Boolean(
    workbench.file && workbench.draft !== workbench.file.content,
  );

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
        <div className={styles.fileEditor}>
          <header>
            <span title={workbench.file.path}>{workbench.file.path}</span>
            <div>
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
          <Suspense
            fallback={
              <div className={styles.editorLoading}>
                {t("inspector.files.loadingEditor", "Loading editor…")}
              </div>
            }
          >
            <InlineChatHost
              surface={inlineSurface}
              adapter={inlineAdapter}
              filePath={workbench.file.path}
              language={languageFor(workbench.file.path)}
              disabled={
                !trusted || hasActiveTurn || workbench.file.truncated
              }
            >
              <LocalMonacoEditor
                height="100%"
                language={languageFor(workbench.file.path)}
                value={workbench.draft}
                onChange={(value) => workbench.setDraft(value ?? "")}
                onMount={(editor) => {
                  editorRef.current = editor;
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
            </InlineChatHost>
          </Suspense>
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

import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import type { editor as monacoEditor } from "monaco-editor";

import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { SettingsSnapshot } from "../../generated/app-server";
import { confirmAction } from "../../platform/confirmAction";
import type { ClientRuntime } from "../../rpc/contracts";
import { formatLocationSuffix, workspacePathFromUri } from "../lsp/locations";
import { LspResultsPanel } from "../lsp/LspResultsPanel";
import { LspSymbolPicker } from "../lsp/LspSymbolPicker";
import {
  unavailableLspProcessAdapter,
  type ProcessAdapter,
} from "../lsp/processAdapter";
import { languageIdForPath, type LspServerRegistry } from "../lsp/registry";
import { useLspNavigation } from "../lsp/useLspNavigation";
import { useLspWorkbench } from "../lsp/useLspWorkbench";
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
import type {
  CodeWorkbenchController,
  EditorTab,
} from "../workbench/useCodeWorkbench";
import { isTabDirty } from "../workbench/useCodeWorkbench";
import type { GhostTextConfig } from "../workbench/ghostText";
import {
  InlineChatHost,
  type InlineChatSurface,
} from "../workbench/inlineChat/InlineChatHost";
import { replaceRange } from "../workbench/inlineChat/lineDiff";
import { createRuntimeInlineEditAdapter } from "../workbench/inlineChat/runtimeInlineEditAdapter";
import { InspectorEmpty } from "./InspectorEmpty";
import {
  baseNameOfPath,
  languageFor,
  pathBreadcrumbs,
} from "./inspectorFormat";
import styles from "./Inspector.module.css";

const LocalMonacoEditor = lazy(() => import("../workbench/LocalMonacoEditor"));

interface FilesPanelProps {
  runtime: ClientRuntime;
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): Promise<void>;
  /** Open a file-tree entry in its own window; defaults to the shared
   * window lifecycle manager. */
  onOpenInNewWindow?(path: string): void | Promise<unknown>;
  /** Stated reason the host cannot open a second window (web build). */
  openInNewWindowReason?: string | null;
  onDownload?: (path: string) => Promise<void>;
  settings?: SettingsSnapshot | null;
  nextEdit?: NextEditConfig | null;
  /** Inline chat runs one ephemeral Session under this project. */
  projectId?: string | null;
  workspacePath?: string | null;
  /** Absolute workspace root; LSP needs it to resolve file URIs. */
  workspaceRoot?: string | null;
  /** Injected process host for language servers (tests use a fake server). */
  lspAdapter?: ProcessAdapter;
  lspRegistry?: LspServerRegistry;
  ghostText?: GhostTextConfig;
}

function ghostTextNotice(ghostText: GhostTextConfig | undefined, t: ReturnType<typeof useTranslation>["t"]): string | null {
  if (!ghostText?.settings.enabled) return null;
  if (ghostText.availability.available && ghostText.endpoint) {
    return t(
      "inspector.files.ghostTextOn",
      "Ghost text on · Tab accepts · Esc dismisses",
    );
  }
  if (ghostText.availability.reason === "no_model") {
    return t(
      "inspector.files.ghostTextNoModel",
      "Ghost text is on, but no Agent model is selected. Pick a model in Settings.",
    );
  }
  return t(
    "inspector.files.ghostTextNoProvider",
    "Ghost text is on, but no model provider is configured. Connect a provider in Settings.",
  );
}

export function FilesPanel({
  runtime,
  trusted,
  hasActiveTurn,
  workbench,
  onOpenFile,
  onOpenInNewWindow,
  openInNewWindowReason = null,
  onDownload,
  settings,
  nextEdit,
  projectId = null,
  workspacePath = null,
  workspaceRoot = null,
  lspAdapter,
  lspRegistry,
  ghostText,
}: FilesPanelProps) {
  const { t } = useTranslation();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const darkMode = useSystemDarkMode();
  const editorRef = useRef<monacoEditor.IStandaloneCodeEditor | null>(null);
  const activeTab =
    workbench.tabs.find((tab) => tab.path === workbench.activePath) ?? null;
  const dirty = activeTab ? isTabDirty(activeTab) : false;
  const readOnly =
    !trusted || hasActiveTurn || Boolean(workbench.file?.truncated);

  const filePath = workbench.file?.path ?? null;
  const languageId = filePath ? languageIdForPath(filePath) : null;

  const lsp = useLspWorkbench({
    workspaceRoot,
    adapter: lspAdapter ?? unavailableLspProcessAdapter,
    registry: lspRegistry,
    document:
      filePath && languageId
        ? { path: filePath, languageId, text: workbench.draft }
        : null,
  });
  const navigation = useLspNavigation({
    lsp,
    workspaceRoot,
    activeFilePath: filePath,
    openFile: onOpenFile,
  });

  const lspStatus =
    lsp.state.status === "unavailable"
      ? t("inspector.lsp.unavailable", "LSP unavailable: {{reason}}", {
          reason: lsp.state.reason ?? "",
        })
      : lsp.state.status === "restarting"
        ? t("inspector.lsp.restarting", "LSP server restarting…")
        : lsp.state.status === "starting"
          ? t("inspector.lsp.starting", "LSP server starting…")
          : null;

  const ghostNotice = ghostTextNotice(ghostText, t);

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
      workbench.setDraft(applySuggestedEdit(workbench.draft, accepted.edit));
    },
  });

  useEffect(() => {
    recentEditsRef.current = [];
    cursorRef.current = null;
    reset();
  }, [editorPath, reset]);

  const handleEditorChange = (value: string | undefined) => {
    if (readOnly) return;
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
    const lastChangedLine = hunk.newText.split("\n").pop() ?? "";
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

  const openInNewWindow = async (path: string) => {
    try {
      if (onOpenInNewWindow) {
        await onOpenInNewWindow(path);
        return;
      }
      const { windowLifecycle } = await import("../windows/useWindowLifecycle");
      await windowLifecycle().open({ kind: "file", path });
    } catch {
      // The window host refused or storage is unavailable; the file stays
      // open in this window and the host reports its own error.
    }
  };

  const requestClose = async (tab: EditorTab) => {
    if (isTabDirty(tab)) {
      const confirmed = await confirmAction(
        t(
          "inspector.files.closeDirty",
          "Discard unsaved changes to {{path}} and close the tab?",
          { path: tab.path },
        ),
        {
          confirmLabel: t(
            "inspector.files.discardChanges",
            "Discard changes",
          ),
          destructive: true,
        },
      );
      if (!confirmed) return;
    }
    workbench.closeTab(tab.path);
  };

  const discardDraft = async () => {
    if (!activeTab || !dirty) return;
    const confirmed = await confirmAction(
      t(
        "inspector.files.discardDraftConfirm",
        "Discard unsaved changes to {{path}}?",
        { path: activeTab.path },
      ),
      {
        confirmLabel: t("inspector.files.discardChanges", "Discard changes"),
        destructive: true,
      },
    );
    if (confirmed) workbench.revertDraft();
  };

  return (
    <div className={styles.filesView}>
      <div
        className={styles.fileTree}
        aria-label={t("inspector.files.label", "Workspace files")}
      >
        {workbench.entries.map((entry) => (
          <div key={entry.path} className={styles.treeRow}>
            <button
              type="button"
              className={styles.treeEntry}
              disabled={entry.kind !== "file"}
              onClick={() => void onOpenFile(entry.path)}
              data-active={
                workbench.activePath === entry.path ? "true" : undefined
              }
              style={{ paddingLeft: `${10 + (entry.path.split("/").length - 1) * 10}px` }}
            >
              <span aria-hidden="true">{entry.kind === "directory" ? "▾" : "·"}</span>
              {entry.name}
            </button>
            {entry.kind === "file" ? (
              <button
                type="button"
                className={styles.treeWindowAction}
                aria-label={`${t("inspector.files.openInNewWindow", "Open in new window")}: ${entry.path}`}
                title={
                  openInNewWindowReason ??
                  t("inspector.files.openInNewWindow", "Open in new window")
                }
                disabled={Boolean(openInNewWindowReason)}
                onClick={() => void openInNewWindow(entry.path)}
              >
                <ExternalLink size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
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
          <div
            className={styles.editorTabs}
            role="tablist"
            aria-label={t("inspector.files.tabs", "Open files")}
          >
            {workbench.tabs.map((tab) => {
              const tabDirty = isTabDirty(tab);
              const name = baseNameOfPath(tab.path);
              return (
                <div
                  key={tab.path}
                  className={styles.editorTab}
                  data-dirty={tabDirty ? "true" : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab.path === workbench.activePath}
                    data-dirty={tabDirty ? "true" : undefined}
                    title={tab.path}
                    onClick={() => workbench.selectTab(tab.path)}
                  >
                    <span className={styles.tabName}>{name}</span>
                    {tabDirty ? (
                      <span
                        className={styles.dirtyDot}
                        data-dirty-dot="true"
                        role="img"
                        aria-label={t("inspector.files.unsaved", "Unsaved")}
                      />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className={styles.tabClose}
                    aria-label={t(
                      "inspector.files.closeTab",
                      "Close {{name}}",
                      { name },
                    )}
                    onClick={() => void requestClose(tab)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          <header>
            <nav
              className={styles.breadcrumbs}
              aria-label={t("inspector.files.breadcrumb", "File path")}
            >
              {pathBreadcrumbs(workbench.file.path).map((segment, index, all) => (
                <span key={`${segment}-${index}`} className={styles.crumb}>
                  {index > 0 ? (
                    <span className={styles.crumbSep} aria-hidden="true">
                      ›
                    </span>
                  ) : null}
                  <span
                    aria-current={
                      index === all.length - 1 ? "location" : undefined
                    }
                  >
                    {segment}
                  </span>
                </span>
              ))}
            </nav>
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
              {onDownload && (
                <button
                  type="button"
                  onClick={() => {
                    setDownloadError(null);
                    void onDownload(workbench.file!.path).catch((error) =>
                      setDownloadError(String(error)),
                    );
                  }}
                >
                  {t("inspector.files.download", "Download")}
                </button>
              )}
              {workbench.file.truncated ? (
                <small>
                  {t("inspector.files.truncatedReadOnly", "Truncated · read-only")}
                </small>
              ) : dirty ? (
                <small>{t("inspector.files.unsaved", "Unsaved")}</small>
              ) : null}
              <button
                type="button"
                onClick={() => void discardDraft()}
                disabled={!dirty || workbench.loading}
              >
                {t("inspector.files.discardDraft", "Discard")}
              </button>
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
          {!trusted ? (
            <p className={styles.readOnlyBanner} role="status">
              {t(
                "inspector.files.readOnly",
                "Read-only: trust this folder to edit files.",
              )}
            </p>
          ) : null}
          {downloadError && <p role="alert">{downloadError}</p>}
          {lspStatus ? (
            <p className={styles.lspStatus} role="status">
              {lspStatus}
            </p>
          ) : null}
          {navigation.definitionEmpty ? (
            <p className={styles.lspStatus} role="status">
              {t("inspector.lsp.noDefinition", "No definition found.")}
            </p>
          ) : null}
          {navigation.definitionError ? (
            <p className={styles.lspError} role="alert">
              {navigation.definitionError}
            </p>
          ) : null}
          {ghostNotice ? (
            <p
              className={styles.editorNotice}
              data-ghost-text-status={
                ghostText?.availability.available && ghostText.endpoint
                  ? "available"
                  : ghostText?.availability.reason ?? "disabled"
              }
            >
              {ghostNotice}
            </p>
          ) : null}
          <div
            className={styles.editorBody}
            data-next-edit-enabled={nextEditEnabled ? "true" : "false"}
          >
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
                  path={workbench.file.path}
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
                  onMount={(editor) => {
                    editorRef.current = editor;
                  }}
                  modelPath={workbench.file.path}
                  revealTarget={navigation.revealTarget}
                  onGoToDefinition={(position) => {
                    void navigation.goToDefinition(position);
                  }}
                  onFindReferences={(position) => {
                    void navigation.findReferences(position);
                  }}
                  onOpenSymbols={() => navigation.openSymbols()}
                  ghostText={ghostText}
                  theme={darkMode ? "vs-dark" : "vs-light"}
                  options={{
                    minimap: { enabled: false },
                    readOnly,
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
            {nextEditEnabled && suggestion ? (
              <NextEditGhost
                suggestion={suggestion}
                latencyMs={latencyMs}
                onAccept={accept}
                onDismiss={dismiss}
              />
            ) : null}
            {hasActiveTurn ? (
              <p className={styles.editorNotice}>
                {t(
                  "inspector.files.locked",
                  "Editing is locked until the active Turn finishes.",
                )}
              </p>
            ) : null}
          </div>
          {navigation.references ? (
            <LspResultsPanel
              title={t("inspector.lsp.referencesTitle", "References")}
              items={navigation.references.items}
              loading={navigation.references.loading}
              error={navigation.references.error}
              emptyMessage={t(
                "inspector.lsp.noReferences",
                "No references found.",
              )}
              onSelect={navigation.selectReference}
              onClose={navigation.closeReferences}
            />
          ) : null}
          {navigation.symbolsOpen ? (
            <LspSymbolPicker
              documentSymbols={() => navigation.loadDocumentSymbols()}
              workspaceSymbols={(query) =>
                navigation.loadWorkspaceSymbols(query)
              }
              locationLabel={(symbol) =>
                `${workspacePathFromUri(symbol.uri, workspaceRoot ?? "")}:${formatLocationSuffix(symbol.selectionRange)}`
              }
              onSelect={navigation.selectSymbol}
              onClose={navigation.closeSymbols}
            />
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
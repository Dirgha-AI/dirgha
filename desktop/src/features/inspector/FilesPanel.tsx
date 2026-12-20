import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";

import { useSystemDarkMode } from "../../app/useSystemDarkMode";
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
import type { CodeWorkbenchController } from "../workbench/useCodeWorkbench";
import { InspectorEmpty } from "./InspectorEmpty";
import { languageFor } from "./inspectorFormat";
import styles from "./Inspector.module.css";

const LocalMonacoEditor = lazy(() => import("../workbench/LocalMonacoEditor"));

interface FilesPanelProps {
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  onOpenFile(path: string): Promise<void>;
  onDownload?: (path: string) => Promise<void>;
  /** Absolute workspace root; LSP needs it to resolve file URIs. */
  workspaceRoot?: string | null;
  /** Injected process host for language servers (tests use a fake server). */
  lspAdapter?: ProcessAdapter;
  lspRegistry?: LspServerRegistry;
}

export function FilesPanel({
  trusted,
  hasActiveTurn,
  workbench,
  onOpenFile,
  onDownload,
  workspaceRoot = null,
  lspAdapter,
  lspRegistry,
}: FilesPanelProps) {
  const { t } = useTranslation();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const darkMode = useSystemDarkMode();
  const dirty = Boolean(
    workbench.file && workbench.draft !== workbench.file.content,
  );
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
          <div className={styles.editorHost}>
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
                onChange={(value) => workbench.setDraft(value ?? "")}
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
                modelPath={workbench.file.path}
                revealTarget={navigation.revealTarget}
                onGoToDefinition={(position) => {
                  void navigation.goToDefinition(position);
                }}
                onFindReferences={(position) => {
                  void navigation.findReferences(position);
                }}
                onOpenSymbols={() => navigation.openSymbols()}
              />
            </Suspense>
          </div>
          {hasActiveTurn ? (
            <p className={styles.editorNotice}>
              {t(
                "inspector.files.locked",
                "Editing is locked until the active Turn finishes.",
              )}
            </p>
          ) : null}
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

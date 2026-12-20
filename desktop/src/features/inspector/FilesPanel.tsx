import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";

import { useSystemDarkMode } from "../../app/useSystemDarkMode";
import type { GhostTextConfig } from "../workbench/ghostText";
import { confirmAction } from "../../platform/confirmAction";
import type {
  CodeWorkbenchController,
  EditorTab,
} from "../workbench/useCodeWorkbench";
import { isTabDirty } from "../workbench/useCodeWorkbench";
import { InspectorEmpty } from "./InspectorEmpty";
import {
  baseNameOfPath,
  languageFor,
  pathBreadcrumbs,
} from "./inspectorFormat";
import styles from "./Inspector.module.css";

const LocalMonacoEditor = lazy(() => import("../workbench/LocalMonacoEditor"));

interface FilesPanelProps {
  trusted: boolean;
  hasActiveTurn: boolean;
  workbench: CodeWorkbenchController;
  ghostText?: GhostTextConfig;
  onOpenFile(path: string): Promise<void>;
  onDownload?: (path: string) => Promise<void>;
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
  trusted,
  hasActiveTurn,
  workbench,
  ghostText,
  onOpenFile,
  onDownload,
}: FilesPanelProps) {
  const { t } = useTranslation();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const darkMode = useSystemDarkMode();
  const ghostNotice = ghostTextNotice(ghostText, t);
  const activeTab =
    workbench.tabs.find((tab) => tab.path === workbench.activePath) ?? null;
  const dirty = activeTab ? isTabDirty(activeTab) : false;
  const readOnly =
    !trusted || hasActiveTurn || Boolean(workbench.file?.truncated);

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
          <button
            key={entry.path}
            type="button"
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
          <div className={styles.editorBody}>
            <Suspense
              fallback={
                <div className={styles.editorLoading}>
                  {t("inspector.files.loadingEditor", "Loading editor…")}
                </div>
              }
            >
              <LocalMonacoEditor
                height="100%"
                path={workbench.file.path}
                language={languageFor(workbench.file.path)}
                value={workbench.draft}
                onChange={(value) => {
                  if (readOnly) return;
                  workbench.setDraft(value ?? "");
                }}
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
        </div>
      ) : (
        <InspectorEmpty
          label={t("inspector.files.empty", "Select a text file to inspect it.")}
        />
      )}
    </div>
  );
}

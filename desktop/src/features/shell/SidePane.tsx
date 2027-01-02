import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  Artifact,
  FileEntry,
  Item,
  SettingsSnapshot,
  Thread,
  Turn,
  WorkflowRun,
} from "../../generated/app-server";
import type {
  DesktopInspectorTab,
  DesktopSidePaneTab,
} from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { confirmAction } from "../../platform/confirmAction";
import { createRuntimeSavvyTaskClient } from "../computer/rpcSavvyClient";
import { InspectorView } from "../inspector/Inspector";
import type { NextEditConfig } from "../nextEdit/useNextEdit";
import { useCodeWorkbench } from "../workbench/useCodeWorkbench";
import { FileViewer } from "./FileViewer";
import { PathZoomBar, basenameOfPath } from "./PathZoomBar";
import type { PathZoomEntry } from "./PathZoomBar";
import type { SidePaneIssue } from "./sidePaneIssues";
import styles from "./SidePane.module.css";

/**
 * The direct children of `zoomPath` in a flat workspace listing: top-level
 * entries at the root, one synthesized folder per prefix below it. A file
 * path (or a path with no entries under it) has no children.
 */
export function childEntriesOf(
  entries: readonly FileEntry[],
  zoomPath: string,
): PathZoomEntry[] {
  const prefix = zoomPath === "" ? "" : `${zoomPath}/`;
  const byPath = new Map<string, PathZoomEntry>();
  for (const entry of entries) {
    const normalized = entry.path.replace(/\\/g, "/");
    if (!normalized.startsWith(prefix)) continue;
    const rest = normalized.slice(prefix.length);
    if (rest === "") continue;
    const [head, ...tail] = rest.split("/");
    const childPath = `${prefix}${head}`;
    if (tail.length > 0) {
      if (!byPath.has(childPath)) {
        byPath.set(childPath, {
          name: head,
          path: childPath,
          kind: "directory",
        });
      }
    } else if (!byPath.has(childPath)) {
      byPath.set(childPath, {
        name: entry.name || head,
        path: childPath,
        kind: entry.kind === "directory" ? "directory" : "file",
      });
    }
  }
  return [...byPath.values()].sort((left, right) =>
    left.kind === right.kind
      ? left.name.localeCompare(right.name)
      : left.kind === "directory"
        ? -1
        : 1,
  );
}

interface SidePaneProps {
  runtime: ClientRuntime;
  thread: Thread | null;
  trusted: boolean;
  turns: Turn[];
  items: Item[];
  workflows: WorkflowRun[];
  artifacts: Artifact[];
  settings?: SettingsSnapshot | null;
  nextEdit?: NextEditConfig | null;
  selectedItemId: string | null;
  inspectorTab: DesktopInspectorTab;
  onSelectItem(itemId: string): void;
  onInspectorTabChange(tab: DesktopInspectorTab): void;
  onDirtyChange(dirty: boolean): void;
  tab: DesktopSidePaneTab;
  onTabChange(tab: DesktopSidePaneTab): void;
  issues: readonly SidePaneIssue[];
  onClose(): void;
  /** Palette file selection: open this path in the pane's workbench. */
  fileOpenRequest?: { path: string; nonce: number } | null;
  onFileOpenHandled?(): void;
  /** File target hydrated at launch. */
  initialFile?: string | null;
  /** Notify the shell when the active editor file changes. */
  onActiveFileChange?(path: string | null): void;
  /** Open a file-tree entry in a separate window. */
  onOpenInNewWindow?(path: string): void | Promise<unknown>;
  /** Stated reason the host cannot open a second window (web build). */
  openInNewWindowReason?: string | null;
  /** Opens Settings so a panel can link to the card that fixes its state. */
  onOpenSettings?: () => void;
}

const TABS: DesktopSidePaneTab[] = ["overview", "issues", "file"];

/**
 * The right side pane (T-236): Overview hosts the inspector's review tools,
 * Issues collects what needs attention, and File is browser mode — a
 * path-zoom bar over a file viewer with line numbers and a minimap. One
 * workbench backs the whole pane, so an editor draft survives switching
 * between the inspector's Files view and the File tab.
 */
export function SidePane({
  runtime,
  thread,
  trusted,
  turns,
  items,
  workflows,
  artifacts,
  settings,
  nextEdit,
  selectedItemId,
  inspectorTab,
  onSelectItem,
  onInspectorTabChange,
  onDirtyChange,
  tab,
  onTabChange,
  issues,
  onClose,
  fileOpenRequest = null,
  onFileOpenHandled,
  initialFile = null,
  onActiveFileChange,
  onOpenInNewWindow,
  openInNewWindowReason = null,
  onOpenSettings,
}: SidePaneProps) {
  const { t } = useTranslation();
  const workbench = useCodeWorkbench(runtime, thread, {
    initialFile,
    onActiveFileChange,
  });
  // One Savvy task client per runtime: the computer-use panel and browser
  // adapter both talk to the app-server's `savvy/task` bridge.
  const savvyClient = useMemo(() => createRuntimeSavvyTaskClient(runtime), [runtime]);
  const [zoomPath, setZoomPath] = useState("");
  const filePath = workbench.file?.path ?? null;
  const dirty = Boolean(
    workbench.file && workbench.draft !== workbench.file.content,
  );

  // A new Session starts browsing at its workspace root; opening a file
  // anywhere (inspector, changes, zoom bar) zooms the breadcrumb to it.
  useEffect(() => {
    setZoomPath("");
  }, [thread?.id]);
  useEffect(() => {
    if (filePath) setZoomPath(filePath);
  }, [filePath]);

  const childEntries = useMemo(
    () => childEntriesOf(workbench.entries, zoomPath),
    [workbench.entries, zoomPath],
  );

  const openFile = async (path: string): Promise<boolean> => {
    if (dirty && workbench.file?.path === path) return true;
    if (
      dirty &&
      !(await confirmAction(
        t(
          "confirm.discardDraft.openFile",
          "Discard the unsaved editor draft and open another file? Your edits cannot be recovered.",
        ),
        {
          confirmLabel: t("confirm.discardDraft.confirm", "Discard draft"),
        },
      ))
    ) {
      return false;
    }
    await workbench.openFile(path);
    return true;
  };

  const handledFileRequestRef = useRef(0);
  useEffect(() => {
    const request = fileOpenRequest;
    if (!request || request.nonce === handledFileRequestRef.current) return;
    handledFileRequestRef.current = request.nonce;
    void (async () => {
      const opened = await openFile(request.path);
      if (opened) onTabChange("file");
      onFileOpenHandled?.();
    })();
    // openFile and onFileOpenHandled are intentionally read at request time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileOpenRequest]);

  const TAB_LABELS: Record<DesktopSidePaneTab, string> = {
    overview: t("shell.sidePane.overview", "Overview"),
    issues: t("shell.sidePane.issues", "Issues"),
    file: filePath
      ? basenameOfPath(filePath)
      : t("shell.sidePane.file", "File"),
  };

  return (
    <aside
      className={styles.pane}
      aria-label={t("shell.sidePane.label", "Right side pane")}
    >
      <div
        className={styles.tabs}
        role="tablist"
        aria-label={t("shell.sidePane.label", "Right side pane")}
      >
        {TABS.map((candidate) => (
          <button
            key={candidate}
            type="button"
            role="tab"
            aria-selected={tab === candidate}
            data-active={tab === candidate || undefined}
            onClick={() => onTabChange(candidate)}
          >
            {TAB_LABELS[candidate]}
            {candidate === "issues" && issues.length > 0
              ? ` ${issues.length}`
              : ""}
          </button>
        ))}
      </div>
      <button
        className={styles.close}
        type="button"
        onClick={onClose}
        aria-label={t("shell.sidePane.close", "Close side pane")}
      >
        <X size={16} />
      </button>

      <div className={styles.panel}>
        {workbench.error ? (
          <p className={styles.error}>{workbench.error}</p>
        ) : null}
        {/* Mounted while hidden, like the terminal inside the inspector: a
            draft or a pasted bundle is worth keeping across tab switches. */}
        <div
          className={styles.fill}
          hidden={tab !== "overview"}
          role="tabpanel"
          aria-label={TAB_LABELS.overview}
        >
          <InspectorView
            runtime={runtime}
            savvyClient={savvyClient}
            thread={thread}
            trusted={trusted}
            turns={turns}
            items={items}
            workflows={workflows}
            artifacts={artifacts}
            settings={settings}
            nextEdit={nextEdit}
            selectedItemId={selectedItemId}
            tab={inspectorTab}
            onSelectItem={onSelectItem}
            onTabChange={onInspectorTabChange}
            onDirtyChange={onDirtyChange}
            onClose={onClose}
            onOpenInNewWindow={onOpenInNewWindow}
            openInNewWindowReason={openInNewWindowReason}
            onOpenSettings={onOpenSettings}
            workbench={workbench}
            showClose={false}
          />
        </div>
        {tab === "issues" ? (
          <div
            className={styles.issues}
            role="tabpanel"
            aria-label={TAB_LABELS.issues}
          >
            {issues.length === 0 ? (
              <p className={styles.empty}>
                {t("shell.sidePane.issuesEmpty", "No issues right now.")}
              </p>
            ) : (
              <ul className={styles.issueList}>
                {issues.map((issue) => (
                  <li
                    key={issue.id}
                    className={styles.issue}
                    data-tone={issue.tone ?? "neutral"}
                  >
                    <span className={styles.issueTitle}>{issue.title}</span>
                    {issue.detail ? (
                      <span className={styles.issueDetail}>
                        {issue.detail}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
        {tab === "file" ? (
          <div
            className={styles.filePanel}
            role="tabpanel"
            aria-label={TAB_LABELS.file}
          >
            <PathZoomBar
              path={zoomPath}
              entries={childEntries}
              onNavigate={setZoomPath}
              onOpenFile={(path) => void openFile(path)}
            />
            {workbench.file ? (
              <FileViewer path={workbench.file.path} content={workbench.draft} />
            ) : (
              <p className={styles.empty}>
                {t(
                  "shell.sidePane.fileEmpty",
                  "Open a file to view it here.",
                )}
              </p>
            )}
          </div>
        ) : null}
      </div>
    </aside>
  );
}

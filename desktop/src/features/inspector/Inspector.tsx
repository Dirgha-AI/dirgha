import { useEffect, useMemo } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  Artifact,
  Item,
  SettingsSnapshot,
  Thread,
  Turn,
  WorkflowRun,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import { confirmAction } from "../../platform/confirmAction";
import {
  createRuntimeCompletionEndpoint,
  inlineCompletionAvailability,
  readInlineCompletionSettings,
} from "../workbench/ghostText";
import type {
  CodeWorkbenchController,
} from "../workbench/useCodeWorkbench";
import { TerminalPanel } from "../workbench/TerminalPanel";
import { useCodeWorkbench } from "../workbench/useCodeWorkbench";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsPanel } from "./CheckpointsPanel";
import { DetailsPanel } from "./DetailsPanel";
import { FilesPanel } from "./FilesPanel";
import { TestsPanel } from "./TestsPanel";
import { VerifyPanel } from "./VerifyPanel";
import styles from "./Inspector.module.css";

export interface InspectorProps {
  runtime: ClientRuntime;
  thread: Thread | null;
  trusted: boolean;
  turns: Turn[];
  items: Item[];
  workflows: WorkflowRun[];
  artifacts: Artifact[];
  settings?: SettingsSnapshot | null;
  selectedItemId: string | null;
  tab: DesktopInspectorTab;
  onSelectItem(itemId: string): void;
  onTabChange(tab: DesktopInspectorTab): void;
  onDirtyChange(dirty: boolean): void;
  onClose(): void;
}

// Verify is deliberately third: it is the tab a reviewer reaches for after
// reading the changes and the files, and before the artifacts.
const tabs: DesktopInspectorTab[] = [
  "changes",
  "files",
  "verify",
  "artifacts",
  "tests",
  "checkpoints",
  "terminal",
  "details",
];

export function Inspector(props: InspectorProps) {
  const workbench = useCodeWorkbench(props.runtime, props.thread);
  return <InspectorView {...props} workbench={workbench} />;
}

export interface InspectorViewProps extends InspectorProps {
  workbench: CodeWorkbenchController;
  /** False when a host pane (the side pane, T-236) owns the close affordance. */
  showClose?: boolean;
}

/**
 * The inspector body over a caller-owned workbench (T-236): the right side
 * pane owns one workbench for both its Overview (this view) and its File
 * tab, so an editor draft survives switching between them.
 */
export function InspectorView({
  runtime,
  thread,
  trusted,
  turns,
  items,
  workflows,
  artifacts,
  settings,
  selectedItemId,
  tab,
  onSelectItem,
  onTabChange,
  onDirtyChange,
  onClose,
  workbench,
  showClose = true,
}: InspectorViewProps) {
  const { t } = useTranslation();
  const completionEndpoint = useMemo(
    () => createRuntimeCompletionEndpoint(runtime),
    [runtime],
  );
  const ghostText = useMemo(
    () => ({
      settings: readInlineCompletionSettings(settings),
      availability: inlineCompletionAvailability(settings),
      endpoint: completionEndpoint,
      workspacePath: thread?.workspacePath ?? undefined,
    }),
    [completionEndpoint, settings, thread?.workspacePath],
  );
  const selected = items.find((item) => item.id === selectedItemId) ?? null;
  const dirty = Boolean(
    workbench.file && workbench.draft !== workbench.file.content,
  );
  const latestTurn = useMemo(
    () =>
      [...turns]
        .sort((left, right) => right.ordinal - left.ordinal)
        .find((turn) =>
          ["completed", "failed", "interrupted"].includes(turn.status),
        ) ?? null,
    [turns],
  );
  const latestWorkflow = useMemo(
    () =>
      [...workflows].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      )[0] ?? null,
    [workflows],
  );
  const hasActiveTurn = turns.some((turn) =>
    ["queued", "running", "waiting_approval"].includes(turn.status),
  );

  useEffect(() => {
    if (!dirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  // Every way of opening a file goes through here: another file replaces
  // the editor draft, so ask first.
  const openFile = async (path: string) => {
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
      return;
    }
    await workbench.openFile(path);
  };

  const openChangedFile = (path: string) => {
    onTabChange("files");
    // The file being edited is shown with its draft as it stands.
    if (dirty && workbench.file?.path === path) return;
    void openFile(path);
  };

  const badge = (candidate: DesktopInspectorTab): number | null => {
    if (candidate === "changes") return workbench.diffs.length || null;
    if (candidate === "artifacts") return artifacts.length || null;
    return null;
  };

  const TAB_LABELS: Record<string, string> = {
    changes: t("inspector.tab.changes", "changes"),
    files: t("inspector.tab.files", "files"),
    verify: t("inspector.tab.verify", "verify"),
    artifacts: t("inspector.tab.artifacts", "artifacts"),
    tests: t("inspector.tab.tests", "tests"),
    checkpoints: t("inspector.tab.checkpoints", "checkpoints"),
    terminal: t("inspector.tab.terminal", "terminal"),
    details: t("inspector.tab.details", "details"),
  };

  return (
    <aside className={styles.inspector} aria-label={t("inspector.label", "Inspector")}>
      <div className={styles.tabs} role="tablist" aria-label={t("inspector.views", "Inspector views")}>
        {tabs.map((candidate) => (
          <button
            key={candidate}
            type="button"
            role="tab"
            aria-selected={tab === candidate}
            onClick={() => onTabChange(candidate)}
          >
            {TAB_LABELS[candidate] ?? candidate}
            {badge(candidate) ? ` ${badge(candidate)}` : ""}
          </button>
        ))}
      </div>
      {showClose ? (
        <button
          className={styles.close}
          type="button"
          onClick={onClose}
          aria-label={t("inspector.closeReview", "Close review panel")}
        >
          <X size={16} />
        </button>
      ) : null}

      <div className={styles.panel}>
        {workbench.error ? <p className={styles.error}>{workbench.error}</p> : null}
        {tab === "changes" ? (
          <ChangesPanel
            thread={thread}
            trusted={trusted}
            hasActiveTurn={hasActiveTurn}
            workbench={workbench}
            onOpenFile={openChangedFile}
          />
        ) : null}
        {tab === "files" ? (
          <FilesPanel
            onDownload={runtime.downloadFile && thread ? (path) => runtime.downloadFile!(thread.id, path) : undefined}
            trusted={trusted}
            hasActiveTurn={hasActiveTurn}
            workbench={workbench}
            ghostText={ghostText}
            onOpenFile={openFile}
          />
        ) : null}
        {/* Mounted while hidden, like the terminal: a pasted bundle is worth
            keeping when the reader visits another tab and comes back. */}
        <VerifyPanel active={tab === "verify"} />
        {tab === "artifacts" ? (
          <ArtifactsPanel
            key={`artifacts:${thread?.id ?? "no-thread"}`}
            runtime={runtime}
            workflow={latestWorkflow}
            artifacts={artifacts}
          />
        ) : null}
        {tab === "tests" ? (
          <TestsPanel
            trusted={trusted}
            hasActiveTurn={hasActiveTurn}
            latestTurn={latestTurn}
            workbench={workbench}
          />
        ) : null}
        {tab === "checkpoints" ? (
          <CheckpointsPanel runtime={runtime} threadId={thread?.id ?? null} />
        ) : null}
        {/* Sibling keys must differ: with one shared key React keeps the
            Artifacts panel mounted beside every other tab. */}
        <TerminalPanel
          key={`terminal:${thread?.id ?? "no-thread"}`}
          runtime={runtime}
          threadId={thread?.id ?? null}
          enabled={trusted}
          active={tab === "terminal"}
        />
        {tab === "details" ? (
          <DetailsPanel
            selected={selected}
            items={items}
            folder={thread?.workspacePath ?? null}
            onSelectItem={onSelectItem}
          />
        ) : null}
      </div>
    </aside>
  );
}

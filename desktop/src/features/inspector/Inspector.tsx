import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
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
import type { ProcessAdapter } from "../lsp/processAdapter";
import type { LspServerRegistry } from "../lsp/registry";
import type { ClientRuntime } from "../../rpc/contracts";
import type { DesktopInspectorTab } from "../../app/useDesktopUi";
import { parseChord } from "../../app/settings/chords";
import { effectiveChord } from "../../app/settings/keybindings";
import { confirmAction } from "../../platform/confirmAction";
import { isMacPlatform } from "../../platform/modKey";
import {
  createRuntimeCompletionEndpoint,
  inlineCompletionAvailability,
  readInlineCompletionSettings,
} from "../workbench/ghostText";
import type { NextEditConfig } from "../nextEdit/useNextEdit";
import { BrowserUsePanel } from "../browser/BrowserUsePanel";
import {
  createTauriBrowserBridge,
  hasTauriHost,
} from "../browser/tauriBrowserBridge";
import { ComputerUsePanel } from "../computer/ComputerUsePanel";
import { createSavvyBrowserBridge } from "../computer/savvyBrowserAdapter";
import type { SavvyTaskClient } from "../computer/savvyClient";
import type {
  CodeWorkbenchController,
} from "../workbench/useCodeWorkbench";
import { TerminalPanel } from "../workbench/TerminalPanel";
import { isTabDirty, useCodeWorkbench } from "../workbench/useCodeWorkbench";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { ChangesPanel } from "./ChangesPanel";
import { CheckpointsPanel } from "./CheckpointsPanel";
import { DetailsPanel } from "./DetailsPanel";
import { FilesPanel } from "./FilesPanel";
import { TestsPanel } from "./TestsPanel";
import { VerifyPanel } from "./VerifyPanel";
import { useGitPanelClient } from "../gitprs/useGitPanelClient";

const GitPanel = lazy(() =>
  import("../gitprs/GitPanel").then((module) => ({ default: module.GitPanel })),
);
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
  nextEdit?: NextEditConfig | null;
  selectedItemId: string | null;
  tab: DesktopInspectorTab;
  onSelectItem(itemId: string): void;
  onTabChange(tab: DesktopInspectorTab): void;
  onDirtyChange(dirty: boolean): void;
  onClose(): void;
  /** Optional LSP injection; defaults resolve to explicit unavailable. */
  workspaceRoot?: string | null;
  lspAdapter?: ProcessAdapter;
  lspRegistry?: LspServerRegistry;
  /** Open a file-tree entry in a separate window. */
  onOpenInNewWindow?(path: string): void | Promise<unknown>;
  /** Stated reason the host cannot open a second window (web build). */
  openInNewWindowReason?: string | null;
  /** Opens Settings from a panel that points at a settings card. */
  onOpenSettings?: () => void;
  /** Optional Savvy bridge client; enables the Savvy-backed panels. */
  savvyClient?: SavvyTaskClient | null;
}

// Verify is deliberately third: it is the tab a reviewer reaches for after
// reading the changes and the files, and before the artifacts.
const tabs: DesktopInspectorTab[] = [
  "changes",
  "files",
  "verify",
  "artifacts",
  "browser",
  "computer",
  "tests",
  "checkpoints",
  "terminal",
  "details",
  "git",
];

/**
 * Translate a bound command chord into the ARIA `aria-keyshortcuts` syntax
 * (`Control+Shift+B`; `Meta+Shift+B` on macOS). Returns undefined when the
 * command has no valid binding, so an attribute is never invented.
 */
function ariaShortcutFor(commandId: string): string | undefined {
  const text = effectiveChord(commandId);
  const chord = text ? parseChord(text) : null;
  if (!chord) return undefined;
  const mac = isMacPlatform();
  const modifiers = new Set<string>();
  if (chord.mod) modifiers.add(mac ? "Meta" : "Control");
  if (chord.ctrl) modifiers.add("Control");
  if (chord.meta) modifiers.add("Meta");
  if (chord.alt) modifiers.add("Alt");
  if (chord.shift) modifiers.add("Shift");
  return [...modifiers, chord.key].join("+");
}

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
  nextEdit,
  selectedItemId,
  tab,
  onSelectItem,
  onTabChange,
  onDirtyChange,
  onClose,
  workspaceRoot,
  lspAdapter,
  lspRegistry,
  onOpenInNewWindow,
  openInNewWindowReason,
  onOpenSettings,
  workbench,
  showClose = true,
  savvyClient = null,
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
  // One adapter per client so the browser panel's effects do not re-subscribe
  // on every render; when no Savvy client is attached the webbuild iframe
  // renderer stays in charge.
  const savvyBrowserBridge = useMemo(
    () => (savvyClient ? createSavvyBrowserBridge(savvyClient) : undefined),
    [savvyClient],
  );
  // In the Tauri shell the browser-use panel drives a native child webview.
  const desktopBrowserBridge = useMemo(
    () => (hasTauriHost() ? createTauriBrowserBridge() : undefined),
    [],
  );
  const selected = items.find((item) => item.id === selectedItemId) ?? null;
  const dirty = workbench.tabs.some(isTabDirty);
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
  const gitClient = useGitPanelClient(runtime, thread?.id ?? null);
  const tabRefs = useRef<Partial<Record<DesktopInspectorTab, HTMLButtonElement | null>>>({});
  const revealedTab = useRef<DesktopInspectorTab | null>(null);
  const toggleShortcut = ariaShortcutFor("view.toggle-inspector");

  const onTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next: number | null = null;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    const nextTab = tabs[next];
    if (!nextTab) return;
    onTabChange(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  // The strip carries eleven tabs, so the selected one can sit past the fold
  // at any width - most often when the tab is chosen from outside the strip
  // (a deep link, a notification) rather than clicked. Reveal it on every
  // change; the strip's scroll-behavior decides how, and the reduced-motion
  // override in the module CSS removes the animation.
  useEffect(() => {
    const node = tabRefs.current[tab];
    if (!node || typeof node.scrollIntoView !== "function") return;
    node.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      // Restoring a persisted tab should not animate the strip on startup.
      behavior: revealedTab.current === null ? "instant" : "auto",
    });
    revealedTab.current = tab;
  }, [tab]);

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

  // Opening another file adds or activates its tab; drafts in other tabs
  // stay put, so no confirmation is needed here.
  const openFile = async (path: string) => {
    await workbench.openFile(path);
  };

  const openChangedFile = (path: string) => {
    onTabChange("files");
    void workbench.openFile(path);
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
    browser: t("inspector.tab.browser", "browser"),
    computer: t("inspector.tab.computer", "computer"),
    tests: t("inspector.tab.tests", "tests"),
    checkpoints: t("inspector.tab.checkpoints", "checkpoints"),
    terminal: t("inspector.tab.terminal", "terminal"),
    details: t("inspector.tab.details", "details"),
    git: t("inspector.tab.git", "git"),
  };

  return (
    <aside
      className={styles.inspector}
      aria-label={t("inspector.label", "Inspector")}
      aria-keyshortcuts={toggleShortcut}
    >
      <div className={styles.tabs} role="tablist" aria-label={t("inspector.views", "Inspector views")}>
        {tabs.map((candidate, index) => (
          <button
            key={candidate}
            ref={(node) => {
              tabRefs.current[candidate] = node;
            }}
            id={`inspector-tab-${candidate}`}
            type="button"
            role="tab"
            aria-selected={tab === candidate}
            aria-controls="inspector-panel"
            tabIndex={tab === candidate ? 0 : -1}
            onClick={() => onTabChange(candidate)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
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
          aria-keyshortcuts={toggleShortcut}
        >
          <X size={16} />
        </button>
      ) : null}

      <div
        className={styles.panel}
        id="inspector-panel"
        role="tabpanel"
        aria-labelledby={`inspector-tab-${tab}`}
      >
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
            runtime={runtime}
            projectId={thread?.projectId ?? null}
            workspacePath={thread?.workspacePath ?? null}
            onDownload={runtime.downloadFile && thread ? (path) => runtime.downloadFile!(thread.id, path) : undefined}
            trusted={trusted}
            hasActiveTurn={hasActiveTurn}
            workbench={workbench}
            ghostText={ghostText}
            settings={settings}
            nextEdit={nextEdit}
            onOpenFile={openFile}
            onOpenInNewWindow={onOpenInNewWindow}
            openInNewWindowReason={openInNewWindowReason}
            workspaceRoot={workspaceRoot ?? thread?.workspacePath ?? null}
            lspAdapter={lspAdapter}
            lspRegistry={lspRegistry}
          />
        ) : null}
        {/* Mounted while hidden, like the terminal: a pasted bundle is worth
            keeping when the reader visits another tab and comes back. */}
        <VerifyPanel active={tab === "verify"} />
        {tab === "artifacts" ? (
          <ArtifactsPanel
            key={`artifacts:${thread?.id ?? "no-thread"}`}
            runtime={runtime}
            threadId={thread?.id ?? null}
            turns={turns}
            workflow={latestWorkflow}
            artifacts={artifacts}
          />
        ) : null}
        {tab === "browser" ? (
          <BrowserUsePanel bridge={desktopBrowserBridge ?? savvyBrowserBridge} />
        ) : null}
        {tab === "computer" ? (
          <ComputerUsePanel
            client={savvyClient}
            runtime={runtime}
            onOpenSettings={onOpenSettings}
          />
        ) : null}
        {tab === "browser" ? <BrowserUsePanel /> : null}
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
        {tab === "git" ? (
          <Suspense fallback={null}>
            <GitPanel client={gitClient} workspaceKey={thread?.id ?? null} />
          </Suspense>
        ) : null}
      </div>
    </aside>
  );
}

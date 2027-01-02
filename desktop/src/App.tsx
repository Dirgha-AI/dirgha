import { Menu, MessageSquarePlus, RotateCw } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { modKey } from "./platform/modKey";
import { confirmAction } from "./platform/confirmAction";
import { projectCanExecute } from "./app/projectPresentation";
import { latestExecutingTurn } from "./app/interactiveTurnRouter";
import { useAppearance } from "./app/useAppearance";
import { useDesktopUi } from "./app/useDesktopUi";
import {
  marketplaceRouteHash,
  parseMarketplaceRoute,
} from "./features/marketplace/routes";
import { useEscapeLayer } from "./app/escapeLayer";
import { FLOATING_REVIEW } from "./app/layout";
import { useFocusHandoff } from "./app/useFocusHandoff";
import { useMediaQuery } from "./app/useMediaQuery";
import { useNavigationDrawer } from "./app/useNavigationDrawer";
import { useComposerCommands } from "./app/useComposerCommands";
import { useCommandKeybindings } from "./app/useCommandKeybindings";
import { useWorkspaceController } from "./app/useWorkspaceController";
import { useOpenInNewWindow } from "./features/windows/useOpenInNewWindow";
import { useWindowTargetHydration } from "./features/windows/useWindowTargetHydration";
import { RuntimeNotice } from "./components/RuntimeNotice";
import {
  Composer,
  type ComposerLaunchIntent,
} from "./features/execution/Composer";
import { runtimeAdvertisesSteer } from "./features/execution/queue/queueModel";
import { DesktopSidebar } from "./features/navigation/DesktopSidebar";
import { KeyboardShortcutsDialog } from "./features/navigation/KeyboardShortcutsDialog";
import { createRuntimeLanesClient } from "./features/lanes/lanesClient";
import { RenameThreadDialog } from "./features/navigation/RenameThreadDialog";
import type { CommandContext } from "./features/navigation/commands";
import {
  createFileSearchProvider,
  createSessionSearchProvider,
} from "./features/navigation/paletteProviders";
import { PaneControls } from "./features/shell/PaneControls";
import { NotificationCenter } from "./features/notifications/NotificationCenter";
import { applyDeepLink, resolveDeepLink } from "./features/notifications/deepLink";
import { createRuntimeNotificationInboxClient } from "./features/notifications/inbox/inboxClient";
import type { InboxDeepLink } from "./features/notifications/inbox/inboxTypes";
import { resolveTrayHost } from "./features/notifications/tray";
import { useApprovalNotifications } from "./features/notifications/useApprovalNotifications";
import { useInboxRunSignals } from "./features/notifications/inbox/useInboxRunSignals";
import { useDesktopTray } from "./features/notifications/useDesktopTray";
import { deriveSidePaneIssues } from "./features/shell/sidePaneIssues";
import { StatusBar } from "./features/shell/StatusBar";
import { TabStrip } from "./features/shell/TabStrip";
import { ConversationSplitter } from "./features/thread/ConversationSplitter";
import { ThreadConversation } from "./features/thread/ThreadConversation";
import { ThreadHeader } from "./features/thread/ThreadHeader";
import { buildTranscript, downloadTranscript } from "./app/transcriptExport";
import { TrustFolderDialog } from "./features/thread/TrustFolderDialog";
import { OnboardingChecklist } from "./features/onboarding/OnboardingChecklist";
import { ONBOARDING_RESET_EVENT } from "./features/settings/sections/OnboardingResetCard";
import { OnboardingLaunchpad } from "./features/onboarding/OnboardingLaunchpad";
import { hasUsableProvider } from "./features/onboarding/providerReadiness";
import { useProviderConnections } from "./features/onboarding/useProviderConnections";
import { useTranscriptMode } from "./features/thread/transcriptMode";
import { useRecommendations } from "./features/recommendations/useRecommendations";
import { SessionFolderContext } from "./features/thread/sessionFolder";
import type { SkillInfo, ThreadMode } from "./generated/app-server";
import type { ClientRuntime } from "./rpc/contracts";
import { resolveSourcePath } from "./features/wiki/wikiModel";
import { initI18n } from "./app/i18n";
import {
  getStartupTimingFile,
  markStartupPhase,
  serializeStartupTiming,
} from "./app/startupTiming";
import { FirstLaunchGate } from "./features/shell/FirstLaunchGate";
import { StartupSkeleton } from "./features/shell/StartupSkeleton";
import styles from "./App.module.css";

// Idempotent: tests render <App> directly without main.tsx.
initI18n();

// Startup timing (W73): boot mark at module start — the earliest point this
// bundle runs. Connect/ready marks live in App below; budgets and the
// measurement run are in docs/release/desktop-startup-budget.md.
markStartupPhase("boot");

const SidePane = lazy(() =>
  import("./features/shell/SidePane").then((module) => ({
    default: module.SidePane,
  })),
);
const ManagementWorkspace = lazy(() =>
  import("./features/management/ManagementWorkspace").then((module) => ({
    default: module.ManagementWorkspace,
  })),
);
const IssuesPage = lazy(() =>
  import("./features/issues/IssuesPage").then((module) => ({
    default: module.IssuesPage,
  })),
);
const LanesPage = lazy(() =>
  import("./features/lanes/LanesPage").then((module) => ({
    default: module.LanesPage,
  })),
);
const NotificationInboxPage = lazy(() =>
  import("./features/notifications/inbox/NotificationInboxPage").then(
    (module) => ({
      default: module.NotificationInboxPage,
    }),
  ),
);
const SettingsDialog = lazy(() =>
  import("./features/settings/SettingsDialog").then((module) => ({
    default: module.SettingsDialog,
  })),
);
const WorkflowComposer = lazy(() =>
  import("./features/workflows/WorkflowComposer").then((module) => ({
    default: module.WorkflowComposer,
  })),
);
const HandoffDialog = lazy(() =>
  import("./features/handoff/HandoffDialog").then((module) => ({
    default: module.HandoffDialog,
  })),
);
// The palette (and cmdk with it) is only needed once the user opens it.
const CommandPalette = lazy(() =>
  import("./features/navigation/CommandPalette").then((module) => ({
    default: module.CommandPalette,
  })),
);

function LoadingSurface({
  children,
  compact = false,
}: {
  children: string;
  compact?: boolean;
}) {
  return (
    <div
      className={styles.loadingSurface}
      data-compact={compact || undefined}
      role="status"
    >
      {children}
    </div>
  );
}

const NAVIGATION_ID = "app-navigation";
const REVIEW_PANEL_ID = "review-panel";
const REVIEW_TOGGLE_ID = "review-toggle";

export function App({
  runtime,
  onFirstTurnComplete,
}: {
  runtime: ClientRuntime;
  /** The shell asks for telemetry consent after the first finished Turn. */
  onFirstTurnComplete?: () => void;
}) {
  const { t } = useTranslation();
  const controller = useWorkspaceController(runtime);
  const firstTurnDone = controller.state.turns.some(
    (candidate) => candidate.completedAt !== null,
  );
  const firstTurnNotified = useRef(false);
  useEffect(() => {
    if (!firstTurnDone || firstTurnNotified.current) return;
    firstTurnNotified.current = true;
    onFirstTurnComplete?.();
  }, [firstTurnDone, onFirstTurnComplete]);
  // Mounted for its effect: paints saved appearance preferences at startup,
  // and exposed so appearance commands in the palette share the same store.
  const appearance = useAppearance();
  const ui = useDesktopUi();
  // Marketplace deep links: `#/marketplace/...` (and the six top-level
  // aliases) open the Marketplace destination on the matching sub-view.
  const openMarketplaceRef = useRef(ui.openMarketplace);
  openMarketplaceRef.current = ui.openMarketplace;
  useEffect(() => {
    if (typeof window === "undefined") return;
    const openFromHash = () => {
      const parsed = parseMarketplaceRoute(window.location.hash);
      if (parsed) void openMarketplaceRef.current(parsed);
    };
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    window.addEventListener("popstate", openFromHash);
    return () => {
      window.removeEventListener("hashchange", openFromHash);
      window.removeEventListener("popstate", openFromHash);
    };
  }, []);
  // Keep the hash in sync while Marketplace is open so every sub-view is a
  // copyable deep link; clear it when leaving so another destination never
  // inherits a Marketplace route.
  useEffect(() => {
    if (typeof window === "undefined" || !window.history?.replaceState) return;
    if (ui.settingsOpen) return;
    if (ui.destination === "marketplace") {
      const nextHash = marketplaceRouteHash(ui.marketplaceRoute);
      if (window.location.hash === nextHash) return;
      try {
        window.history.replaceState(null, "", nextHash);
      } catch {
        // Deep-link hash sync is best-effort; navigation works without it.
      }
      return;
    }
    if (parseMarketplaceRoute(window.location.hash)) {
      try {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`,
        );
      } catch {
        // Ignore environments that disallow history updates.
      }
    }
  }, [ui.destination, ui.marketplaceRoute, ui.settingsOpen]);
  const openInNewWindow = useOpenInNewWindow();
  const windowTarget = useWindowTargetHydration({
    controller,
    ui,
    verifyFile: async (path, threadId) => {
      try {
        await runtime.request("file/read", { threadId, path, maxBytes: 1 });
        return true;
      } catch {
        return false;
      }
    },
  });
  // One lanes client per runtime: a changed host is a new source, not a
  // re-created client on every render.
  const lanesClient = useMemo(
    () => createRuntimeLanesClient(runtime),
    [runtime],
  );
  const {
    narrow,
    open: navigationOpen,
    buttonRef: navigationButtonRef,
    reveal: revealNavigation,
    close: closeNavigation,
  } = useNavigationDrawer(NAVIGATION_ID);
  const floatingReviewWidth = useMediaQuery(FLOATING_REVIEW);
  const transcript = useTranscriptMode();
  const runComposerCommand = useComposerCommands(controller, ui);
  const [composerIntent, setComposerIntent] =
    useState<ComposerLaunchIntent | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [onboardingReset, setOnboardingReset] = useState(0);
  useEffect(() => {
    const show = () => setOnboardingReset((count) => count + 1);
    window.addEventListener(ONBOARDING_RESET_EVENT, show);
    return () => window.removeEventListener(ONBOARDING_RESET_EVENT, show);
  }, []);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [fileOpenRequest, setFileOpenRequest] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  // Shared by the Skills destination and Settings > Agent > Skills: both
  // start a Session that authors the Skill through the composer intent.
  const createSkillThread = async (skill: SkillInfo) => {
    if (!(await ui.navigateTo("threads"))) return;
    const created = await controller.createThread("code", "Create a Skill");
    if (!created) return;
    setComposerIntent({
      threadId: created.id,
      prompt:
        skill.defaultPrompt ??
        `Use $${skill.name} to create a focused reusable Skill for this project.`,
      skillIds: [skill.id],
    });
  };
  // The project whose "Trust folder" confirmation is open, if any.
  const [trustPromptFor, setTrustPromptFor] = useState<string | null>(null);
  const { state, selectedProject, selectedThread } = controller;
  // Startup timing (W73): connect when runtime status work begins (App's
  // mount is that point — the controller effect subscribes and calls
  // runtime.status() from here), ready on the first ready phase. Marks are
  // idempotent, so StrictMode/reconnect cannot move the boot → ready window.
  useEffect(() => {
    markStartupPhase("connect");
  }, []);
  const startupReadyMarked = useRef(false);
  useEffect(() => {
    if (state.runtime.phase !== "ready" || startupReadyMarked.current) return;
    startupReadyMarked.current = true;
    markStartupPhase("ready");
    const timingFile = getStartupTimingFile();
    if (timingFile) {
      console.info(
        `[dirgha] startup timing → ${timingFile}: ${serializeStartupTiming()}`,
      );
    }
  }, [state.runtime.phase]);
  const activeTurn = latestExecutingTurn(state.turns, selectedThread?.id);
  // Steering a queued message is only offered when the app server says it
  // takes mid-Turn input; the queue explains the disabled state otherwise.
  const steerSupported = runtimeAdvertisesSteer(state.runtime.serverInfo);
  const queuedTurns = state.turns
    .filter(
      (turn) =>
        turn.threadId === selectedThread?.id && turn.status === "queued",
    )
    .sort((left, right) => left.ordinal - right.ordinal);
  const hasPendingTurn = state.turns.some(
    (turn) =>
      turn.threadId === selectedThread?.id &&
      ["queued", "running", "waiting_approval"].includes(turn.status),
  );
  // Follow-up cards for the newest finished Turn. Local rules by default; a
  // failure or a streaming Turn simply shows nothing.
  const recommendationSession = useRecommendations({
    threadId: selectedThread?.id ?? null,
    turns: state.turns,
    items: state.items,
    busy: state.busy || hasPendingTurn,
  });
  const latestWorkflow =
    [...state.workflows].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    )[0] ?? null;
  const activeWorkflow = latestWorkflow
    ? ["queued", "running", "waiting"].includes(latestWorkflow.status)
    : false;
  // Readiness comes from the connection catalog, not the legacy settings
  // provider/model view: the model catalog is always populated, and a
  // built-in local template reports configured even when nothing listens.
  const providerConnections = useProviderConnections(
    runtime,
    state.settings !== null,
    state.settings
      ? `${state.settings.configRevision}:${ui.settingsOpen ? "open" : "closed"}`
      : null,
  );
  const hasConfiguredModel = hasUsableProvider(
    providerConnections,
    selectedThread?.connectionId ?? null,
  );
  const workspaceAvailable = projectCanExecute(selectedProject);
  const threadUnreadable =
    selectedThread !== null && state.unreadableThreadId === selectedThread.id;
  const composerEditable =
    state.runtime.phase === "ready" &&
    workspaceAvailable &&
    selectedThread !== null &&
    !threadUnreadable;
  // Unknown readiness (catalog not loaded yet) never blocks Send; a known
  // state with no usable provider does, so a Turn cannot fail server-side.
  const modelReady = providerConnections === null || hasConfiguredModel;
  const agentExecutionEnabled =
    composerEditable && selectedProject?.trustState === "trusted" && modelReady;
  const runtimeOffline =
    state.runtime.phase === "crashed" || state.runtime.phase === "stopped";
  const disabledReason =
    state.runtime.phase !== "ready"
      ? selectedProject?.trustState === "trusted"
        ? t(
            "app.disabled.trustedWaiting",
            "Trusted — start the service to continue.",
          )
        : runtimeOffline
          ? t(
              "app.disabled.offline",
              "Local service is offline — restart it to continue.",
            )
          : t("app.disabled.waiting", "Waiting for the local App Server.")
      : !selectedProject
        ? t("app.disabled.noProject", "Open a project to begin.")
        : !workspaceAvailable
          ? t(
              "app.disabled.folderUnavailable",
              "The original folder is unavailable. This Session remains readable.",
            )
        : selectedProject.trustState !== "trusted"
          ? t("app.disabled.untrusted", "Trust this folder before agent execution.")
          : !selectedThread
            ? t("app.disabled.noThread", "Create a Session to begin.")
            : threadUnreadable
              ? t(
                  "app.disabled.unreadable",
                  "This Session's file can't be read right now.",
                )
              : !modelReady
                ? t(
                    "app.disabled.noModel",
                    "Connect a model to send a message.",
                  )
                : null;
  const showingThreads = ui.destination === "threads";
  // While the runtime connects, the workspace shows the startup skeleton
  // instead of flashing the empty/onboarding shell. An error keeps the real
  // shell so RuntimeNotice stays visible; stopped/crashed are offline states,
  // never the skeleton.
  // A restart of an already-open Session keeps its view instead of replacing it
  // with the startup skeleton; only the first connect (no Session on screen yet)
  // shows the skeleton.
  const startupConnecting =
    state.runtime.phase === "starting" &&
    state.error === null &&
    selectedThread === null;
  // Pane chrome (T-235): expanding the thread pane takes the whole shell row,
  // and a collapsed sidebar unmounts the same way. On a narrow window the
  // sidebar is a drawer, never collapsed, so its menu button keeps working.
  const sidebarHidden =
    (ui.sidebarCollapsed || ui.threadExpanded) && !narrow;
  const inspectorVisible = Boolean(
    showingThreads && selectedThread && ui.inspectorOpen && !ui.threadExpanded,
  );
  const projectThreads = selectedProject
    ? state.threads.filter((thread) => thread.projectId === selectedProject.id)
    : [];
  const activeTurnCount = state.turns.filter(
    (turn) =>
      turn.threadId === selectedThread?.id &&
      ["running", "waiting_approval"].includes(turn.status),
  ).length;
  const sidePaneIssues = deriveSidePaneIssues(
    state.items.filter((item) => item.threadId === selectedThread?.id),
    state.approvals.filter(
      (approval) => approval.threadId === selectedThread?.id,
    ),
    t("shell.sidePane.issue.approval", "Approval pending"),
  );
  const selectThreadWithGuard = (threadId: string) => {
    if (threadId === state.selectedThreadId) return;
    void (async () => {
      if (await ui.confirmDiscardInspectorDraft()) {
        await controller.selectThread(threadId);
      }
    })();
  };
  const createThreadWithGuard = (mode?: ThreadMode) => {
    void (async () => {
      if (!(await ui.confirmDiscardInspectorDraft())) return;
      if (!selectedProject) {
        await controller.openProject();
        return;
      }
      await controller.createThread(mode);
    })();
  };
  const selectedThreadId = selectedThread?.id ?? null;
  const paletteFileProvider = useMemo(
    () => createFileSearchProvider(runtime, selectedThreadId),
    [runtime, selectedThreadId],
  );
  const paletteSessionProvider = useMemo(
    () => createSessionSearchProvider(state.threads),
    [state.threads],
  );
  useEffect(() => {
    setFileOpenRequest(null);
  }, [selectedThreadId]);
  const openFileFromPalette = (path: string) => {
    if (!selectedThread) return;
    ui.openInspector();
    setFileOpenRequest((current) => ({
      path,
      nonce: (current?.nonce ?? 0) + 1,
    }));
  };
  // Notifications (D12): an approval raises one in-app entry and one OS
  // attempt; a click resolves back to its exact thread/approval. Tray and
  // background-session state ride the same shell state.
  const notifications = useApprovalNotifications({
    approvals: state.approvals,
    threads: state.threads,
    onOpen: async (target) => {
      const plan = resolveDeepLink(target, {
        threads: state.threads,
        selectedThreadId: state.selectedThreadId,
        destination: ui.destination,
      });
      await applyDeepLink(plan, {
        navigateToThreads: () => ui.navigateTo("threads"),
        focusThread: (threadId) => controller.selectThread(threadId),
        focusItem: (itemId) => controller.selectItem(itemId),
        openApproval: () => ui.openInspector("details"),
      });
    },
  });
  // Finished/failed run events ride the controller's live event stream and
  // land in the same reducer/store as approvals (preferences respected).
  useInboxRunSignals({
    subscribe: controller.subscribeEvents,
    record: notifications.record,
    artifacts: state.artifacts,
  });
  const inboxClient = useMemo(
    () => createRuntimeNotificationInboxClient(notifications),
    [notifications],
  );
  const openInboxLink = (link: InboxDeepLink) => {
    const root = selectedThread?.workspacePath ?? selectedProject?.canonicalPath;
    if (link.kind === "session") {
      const plan = resolveDeepLink(
        {
          threadId: link.threadId,
          approvalId: link.approvalId,
          turnId: link.turnId,
          itemId: link.itemId,
        },
        {
          threads: state.threads,
          selectedThreadId: state.selectedThreadId,
          destination: ui.destination,
        },
      );
      void (async () => {
        const outcome = await applyDeepLink(plan, {
          navigateToThreads: () => ui.navigateTo("threads"),
          focusThread: (threadId) => controller.selectThread(threadId),
          focusItem: (itemId) => controller.selectItem(itemId),
          openApproval: () => ui.openInspector("details"),
        });
        if (outcome !== "focused" || !link.filePath) return;
        const thread = state.threads.find(
          (candidate) => candidate.id === link.threadId,
        );
        const fileRoot = thread?.workspacePath ?? root;
        if (fileRoot) {
          await runtime
            .openPath(resolveSourcePath(fileRoot, link.filePath))
            .catch(() => undefined);
        }
      })();
      return;
    }
    if (root) {
      void runtime
        .openPath(resolveSourcePath(root, link.filePath))
        .catch(() => undefined);
    }
  };
  const trayHost = useMemo(() => resolveTrayHost(), []);
  useDesktopTray({
    host: trayHost,
    activeSessions: activeTurnCount,
    unread: notifications.unread,
    canCreateSession: Boolean(selectedProject) && !state.busy,
    onShowWindow: () => window.focus(),
    onNewSession: createThreadWithGuard,
    onQuit: () => window.close(),
  });
  const selectThreadFromPalette = (threadId: string) => {
    closeNavigation();
    if (threadId === state.selectedThreadId && ui.destination === "threads") return;
    void (async () => {
      if (!(await ui.confirmDiscardInspectorDraft())) return;
      if (ui.destination !== "threads" && !(await ui.navigateTo("threads"))) return;
      await controller.selectThread(threadId);
    })();
  };
  const exportTranscript = (format: "md" | "json") => {
    if (!selectedThread) return;
    downloadTranscript(
      buildTranscript(
        { threadId: selectedThread.id, title: selectedThread.title },
        state.turns,
        state.items,
        new Date().toISOString(),
      ),
      format,
    );
  };

  const commandContext: CommandContext = {
    destination: ui.destination,
    narrow,
    busy: state.busy,
    settingsOpen: ui.settingsOpen,
    configPath: state.settings?.configPath ?? null,
    project: selectedProject,
    thread: selectedThread,
    transcriptMode: transcript.mode,
    theme: appearance.appearance.theme,
    hasImportedTheme: Boolean(appearance.appearance.importedTheme),
    fontSize: appearance.appearance.fontSize,
    clipboardAvailable:
      typeof navigator !== "undefined" &&
      Boolean(navigator.clipboard?.writeText),
    navigate: (destination) => {
      closeNavigation();
      void ui.navigateTo(destination);
    },
    openCommandPalette: () => setCommandPaletteOpen((open) => !open),
    openKeyboardShortcuts: () => {
      closeNavigation();
      setCommandPaletteOpen(false);
      setShortcutsHelpOpen(true);
    },
    openSettings: (section) => {
      closeNavigation();
      ui.openSettings(section);
    },
    closeSettings: ui.closeSettings,
    createThread: (mode) => {
      closeNavigation();
      createThreadWithGuard(mode);
    },
    forkThread: () => {
      void (async () => {
        if (await ui.confirmDiscardInspectorDraft()) {
          await controller.forkThread();
        }
      })();
    },
    renameThread: () => {
      if (selectedThread) {
        setRenameTarget({ id: selectedThread.id, title: selectedThread.title });
      }
    },
    archiveThread: () => {
      if (!selectedThread) return;
      const target = selectedThread;
      void (async () => {
        const confirmed = await confirmAction(
          t(
            "confirm.archiveThread",
            "Archive this Session? Its canonical history is preserved.",
          ),
          {
            title: t("session.archiveTitle", "Archive {{title}}", {
              title: target.title,
            }),
            confirmLabel: t("session.archive", "Archive"),
            destructive: true,
          },
        );
        if (!confirmed) return;
        if (
          target.id === state.selectedThreadId &&
          !(await ui.confirmDiscardInspectorDraft())
        ) {
          return;
        }
        await controller.archiveThread(target.id);
      })();
    },
    deleteThread: () => {
      if (!selectedThread) return;
      const target = selectedThread;
      void (async () => {
        const confirmed = await confirmAction(
          t(
            "confirm.deleteThread",
            "Permanently delete this Session? Conversation and Goal history will be removed. Workspace files stay untouched.",
          ),
          {
            title: t("session.deleteTitle", "Delete {{title}}", {
              title: target.title,
            }),
            confirmLabel: t("session.delete", "Delete permanently"),
            destructive: true,
          },
        );
        if (!confirmed) return;
        if (
          target.id === state.selectedThreadId &&
          !(await ui.confirmDiscardInspectorDraft())
        ) {
          return;
        }
        await controller.deleteThread(target.id);
      })();
    },
    openProject: () => {
      void (async () => {
        if (await ui.confirmDiscardInspectorDraft()) {
          await controller.openProject();
        }
      })();
    },
    trustProject: () => {
      if (selectedProject) setTrustPromptFor(selectedProject.id);
    },
    restartRuntime: () => {
      void controller.restartRuntime();
    },
    toggleInspector: () => {
      void ui.toggleInspector();
    },
    openInspector: (tab) => ui.openInspector(tab),
    toggleSidebar: ui.toggleSidebar,
    toggleThreadExpanded: ui.toggleThreadExpanded,
    setTranscriptMode: transcript.selectMode,
    setTheme: (theme) => appearance.set("theme", theme),
    resetAppearance: appearance.reset,
    setFontSize: (size) => appearance.set("fontSize", size),
    copyText: (text) => {
      const clipboard = navigator.clipboard;
      if (!clipboard?.writeText) return;
      void clipboard.writeText(text).catch(() => undefined);
    },
    openConfigFile: () => {
      const path = state.settings?.configPath;
      if (!path) return;
      void runtime.openPath(path).catch(() => undefined);
    },
    openHandoff: () => {
      closeNavigation();
      setCommandPaletteOpen(false);
      setHandoffOpen(true);
    },
    exportTranscript,
    canOpenInNewWindow: openInNewWindow.multiWindow,
    openInNewWindowReason: openInNewWindow.disabledReason,
    openCurrentSessionInNewWindow: () => {
      if (!selectedThread) return;
      void openInNewWindow.openSession(selectedThread.id);
    },
  };
  // Shell-level chords, resolved through the keybinding settings on every
  // press. Commands with their own listener (new thread in the sidebar,
  // transcript cycling) are absent here on purpose — nothing runs twice.
  useCommandKeybindings({
    "nav.command-palette": () =>
      setCommandPaletteOpen((open) => !open),
    "nav.settings": () => ui.openSettings(),
    "nav.keyboard-shortcuts": () =>
      setShortcutsHelpOpen((open) => !open),
    // Same availability rules as the palette rows these chords stand for.
    "action.open-project": () => {
      if (!state.busy) commandContext.openProject();
    },
    "view.toggle-sidebar": ui.toggleSidebar,
    "view.toggle-inspector": () => {
      if (selectedThread) void ui.toggleInspector();
    },
  });
  const recentThreads = [...state.threads]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, 5);
  // First-run checklist signals come from live app state, so opening a
  // workspace or sending a Turn completes a step without a second click.
  // Settings being null means we have not read the provider list yet: never
  // count that as a configured provider.
  const onboardingSignals = useMemo(
    () => ({
      "provider-key": state.settings !== null && hasConfiguredModel,
      workspace: Boolean(selectedProject),
      "first-message": state.turns.some(
        (turn) => turn.prompt.trim().length > 0,
      ),
    }),
    [hasConfiguredModel, selectedProject, state.settings, state.turns],
  );
  const focusComposer = () => {
    const input = document.getElementById("turn-prompt");
    if (input instanceof HTMLTextAreaElement) {
      input.focus();
      input.scrollIntoView?.({ block: "nearest" });
    }
  };
  const composeFirstMessage = () => {
    if (document.getElementById("turn-prompt")) {
      focusComposer();
      return;
    }
    if (!selectedProject || !projectCanExecute(selectedProject)) return;
    void (async () => {
      if (!(await ui.confirmDiscardInspectorDraft())) return;
      const created = await controller.createThread();
      if (!created) return;
      window.requestAnimationFrame(() => focusComposer());
    })();
  };
  const openWorkspaceFromChecklist = () => {
    closeNavigation();
    void (async () => {
      if (await ui.confirmDiscardInspectorDraft()) {
        await controller.openProject();
      }
    })();
  };
  const configureProviderFromChecklist = () => {
    closeNavigation();
    ui.openSettings("agent-config");
  };
  // On a narrower window the review panel floats over the page: it holds the
  // keyboard and Escape until it is closed, like a dialog. Its Escape layer
  // exists while the panel is open, so a dialog opened later stays above it
  // even if the window then narrows.
  const reviewFloating = inspectorVisible && floatingReviewWidth;
  useEscapeLayer(() => {
    if (reviewFloating) void ui.closeInspector();
  }, inspectorVisible);
  // A wider window stops it floating without closing it: focus stays put.
  useFocusHandoff(reviewFloating, REVIEW_PANEL_ID, () =>
    inspectorVisible ? null : document.getElementById(REVIEW_TOGGLE_ID),
  );

  // Until the local host has reported Ready once, the launch shows the gate
  // (starting skeleton, or one blocking state with a retry) and never the
  // workspace shell in an error state (audit row 10).
  if (!state.runtimeReadyOnce) {
    return (
      <main className={`${styles.shell} ${styles.firstLaunch}`}>
        <section
          id="main-workspace"
          tabIndex={-1}
          className={styles.firstLaunchSection}
          aria-label={t("app.workspaceRegion", "Workspace")}
        >
          <FirstLaunchGate
            runtime={state.runtime}
            error={state.error}
            busy={state.busy}
            onRetry={() => void controller.restartRuntime()}
          />
        </section>
      </main>
    );
  }

  return (
    <main
      className={styles.shell}
      data-inspector={inspectorVisible}
      data-layout={narrow ? "narrow" : undefined}
      data-review={reviewFloating ? "floating" : undefined}
      data-sidebar-collapsed={sidebarHidden || undefined}
      data-pane-expanded={ui.threadExpanded ? "thread" : undefined}
    >
      <a
        className={styles.skipLink}
        href="#main-workspace"
        onClick={(event) => {
          event.preventDefault();
          const target = document.getElementById("main-workspace");
          target?.focus();
          target?.scrollIntoView?.({ block: "start" });
        }}
      >
        {t("app.skipToMain", "Skip to main content")}
      </a>
      {sidebarHidden ? null : (
        <DesktopSidebar
        id={NAVIGATION_ID}
        drawer={narrow ? (navigationOpen ? "open" : "closed") : undefined}
        inert={reviewFloating}
        onRevealDrawer={revealNavigation}
        onCloseDrawer={closeNavigation}
        projects={state.projects}
        threads={state.threads}
        selectedProjectId={state.selectedProjectId}
        selectedThreadId={state.selectedThreadId}
        query={ui.sessionQuery}
        busy={state.busy}
        runtime={state.runtime}
        destination={ui.destination}
        marketplaceRoute={ui.marketplaceRoute}
        settingsOpen={ui.settingsOpen}
        onOpenCommandPalette={() => {
          closeNavigation();
          setCommandPaletteOpen(true);
        }}
        onDestination={(destination) => {
          closeNavigation();
          if (destination === "marketplace") void ui.openMarketplace({ section: "hub" });
          else void ui.navigateTo(destination);
        }}
        onMarketplaceSection={(section) => {
          closeNavigation();
          void ui.openMarketplace({ section });
        }}
        onOpenSettings={() => {
          closeNavigation();
          ui.openSettings();
        }}
        onQueryChange={ui.setSessionQuery}
        onOpenProject={() => {
          void (async () => {
            if (await ui.confirmDiscardInspectorDraft()) {
              await controller.openProject();
            }
          })();
        }}
        onSelectProject={(projectId) => {
          if (projectId === state.selectedProjectId) return;
          void (async () => {
            if (await ui.confirmDiscardInspectorDraft()) {
              await controller.selectProject(projectId);
            }
          })();
        }}
        onCreateThread={() => {
          closeNavigation();
          createThreadWithGuard();
        }}
        onSelectThread={(threadId) => {
          closeNavigation();
          if (threadId === state.selectedThreadId) return;
          void (async () => {
            if (await ui.confirmDiscardInspectorDraft()) {
              await controller.selectThread(threadId);
            }
          })();
        }}
        onRenameThread={controller.renameThread}
        onArchiveThread={async (threadId) => {
          if (
            threadId === state.selectedThreadId &&
            !(await ui.confirmDiscardInspectorDraft())
          ) {
            return;
          }
          await controller.archiveThread(threadId);
        }}
        onDeleteThread={async (threadId) => {
          if (
            threadId === state.selectedThreadId &&
            !(await ui.confirmDiscardInspectorDraft())
          ) {
            return;
          }
          await controller.deleteThread(threadId);
        }}
        onOpenInNewWindow={(threadId) => {
          void openInNewWindow.openSession(threadId);
        }}
        openInNewWindowReason={openInNewWindow.disabledReason}
        />
      )}

      {navigationOpen ? (
        // A pointer target only: Escape and the menu button close it too.
        <div className={styles.navigationScrim} aria-hidden="true" onClick={closeNavigation} />
      ) : null}

      <section
        id="main-workspace"
        tabIndex={-1}
        className={styles.workspace}
        aria-label={t("app.workspaceRegion", "Workspace")}
        aria-labelledby={
          showingThreads && !startupConnecting ? "thread-title" : undefined
        }
        inert={navigationOpen || reviewFloating}
      >
        <button
          ref={navigationButtonRef}
          className={styles.navigationButton}
          type="button"
          aria-controls={NAVIGATION_ID}
          aria-expanded={navigationOpen}
          aria-label={t("sidebar.label", "Projects and Sessions")}
          onClick={revealNavigation}
        >
          <Menu size={18} />
        </button>
        <RuntimeNotice
          browserHost={runtime.host?.kind === "browser"}
          runtime={state.runtime}
          error={state.error}
          busy={state.busy}
          onRestart={() => void controller.restartRuntime()}
          onDismissError={controller.dismissError}
        />
        {startupConnecting ? (
          <StartupSkeleton />
        ) : showingThreads ? (
          <>
            <div className={styles.chromeRow}>
              <TabStrip
                threads={projectThreads}
                selectedThreadId={state.selectedThreadId}
                busy={state.busy}
                onSelectThread={selectThreadWithGuard}
                onCreateThread={createThreadWithGuard}
              />
              <PaneControls
                sidebarCollapsed={ui.sidebarCollapsed}
                onToggleSidebar={ui.toggleSidebar}
                threadExpanded={ui.threadExpanded}
                onToggleThreadExpanded={ui.toggleThreadExpanded}
                canToggleSidebar={!narrow}
              />
            </div>
            <ThreadHeader
              project={selectedProject}
              thread={selectedThread}
              runtime={state.runtime}
              busy={state.busy}
              inspectorOpen={inspectorVisible}
              hasActiveWork={hasPendingTurn || activeWorkflow}
              onTrustProject={() => setTrustPromptFor(selectedProject?.id ?? null)}
              onForkThread={() => {
                void (async () => {
                  if (await ui.confirmDiscardInspectorDraft()) {
                    await controller.forkThread();
                  }
                })();
              }}
              onCreatePaperThread={() => {
                void (async () => {
                  if (await ui.confirmDiscardInspectorDraft()) {
                    await controller.createThread("paper");
                  }
                })();
              }}
              onToggleInspector={() => void ui.toggleInspector()}
              onHandoff={() => setHandoffOpen(true)}
              onExportTranscript={() => exportTranscript("md")}
              reviewButtonId={REVIEW_TOGGLE_ID}
            />

            <section className={styles.threadViewport}>
              {!startupConnecting && state.runtime.phase === "ready" ? (
                <div className={styles.onboardingDock}>
                  <OnboardingChecklist
                    key={onboardingReset}
                    signals={onboardingSignals}
                    onConfigureProvider={configureProviderFromChecklist}
                    onChooseWorkspace={openWorkspaceFromChecklist}
                    onComposeFirstMessage={
                      selectedThread ||
                      (selectedProject && projectCanExecute(selectedProject))
                        ? composeFirstMessage
                        : undefined
                    }
                  />
                </div>
              ) : null}
              <div className={styles.threadViewportBody}>
              {!selectedProject ? (
                <OnboardingLaunchpad
                  hasConfiguredModel={hasConfiguredModel}
                  onOpenProject={() => {
                    void (async () => {
                      if (await ui.confirmDiscardInspectorDraft()) {
                        await controller.openProject();
                      }
                    })();
                  }}
                  onConfigureModel={() => ui.openSettings("agent-config")}
                  onOpenControlPlane={() => void ui.navigateTo("control-plane")}
                />
              ) : !selectedThread ? (
                <div className={styles.startState}>
                  <p className={styles.startEyebrow}>
                    {selectedProject.displayName}
                  </p>
                  <h2>{t("app.noSessions.title", "No Sessions here yet.")}</h2>
                  <p>
                    {t(
                      "app.noSessions.body",
                      "Start with a clear outcome and a way to verify it. Dirgha will keep the conversation and execution trail together.",
                    )}
                  </p>
                  <div className={styles.startActions}>
                    <button
                      type="button"
                      onClick={() => {
                        void (async () => {
                          if (await ui.confirmDiscardInspectorDraft()) {
                            await controller.createThread();
                          }
                        })();
                      }}
                    >
                      <MessageSquarePlus size={16} />
                      {t("app.noSessions.newThread", "New Session")}
                    </button>
                    <span>
                      {t("app.noSessions.shortcut", "{{modKey}}N from anywhere", {
                        modKey: modKey(),
                      })}
                    </span>
                  </div>
                </div>
              ) : threadUnreadable ? (
                <div className={styles.startState} role="alert">
                  <p className={styles.startEyebrow}>{selectedThread.title}</p>
                  <h2>
                    {t(
                      "app.unreadable.title",
                      "This Session can't be read right now.",
                    )}
                  </h2>
                  <p>
                    {t(
                      "app.unreadable.body",
                      "Its file is on disk but may be locked, still syncing, or damaged. Nothing was deleted: once the file can be read, the conversation opens as before.",
                    )}
                  </p>
                  <div className={styles.startActions}>
                    <button
                      type="button"
                      disabled={state.busy}
                      onClick={() => void controller.selectThread(selectedThread.id)}
                    >
                      <RotateCw size={16} />
                      {t("app.unreadable.retry", "Try again")}
                    </button>
                  </div>
                </div>
              ) : (
                <SessionFolderContext.Provider value={selectedThread.workspacePath}>
                  <ThreadConversation
                    key={selectedThread.id}
                    turns={state.turns}
                    items={state.items}
                    approvals={state.approvals}
                    plansByTurnId={state.plansByTurnId}
                    goalOutcome={state.goalOutcome}
                    historyLoaded={state.historyLoaded}
                    selectedItemId={state.selectedItemId}
                    transcriptMode={transcript.mode}
                    busy={state.busy}
                    runtime={runtime}
                    artifacts={state.artifacts}
                    onSelectItem={controller.selectItem}
                    onOpenInspector={ui.openInspector}
                    onRespondToApproval={(approvalId, decision) =>
                      void controller.respondToApproval(approvalId, decision)
                    }
                    onRetryTurn={(turnId) => void controller.retryTurn(turnId)}
                    onCancelQueuedTurn={(turnId) =>
                      void controller.interruptTurn(turnId)
                    }
                    onConfigureModel={() => ui.openSettings("agent-config")}
                    threadId={selectedThread.id}
                    threads={state.threads}
                    onOpenThread={selectThreadWithGuard}
                  />
                </SessionFolderContext.Provider>
              )}
              </div>
            </section>

            {selectedProject && selectedProject.trustState !== "trusted" ? (
              <div className={styles.trustNotice} role="status">
                <div className={styles.trustCopy}>
                  <p>{t("app.trust.inline", "Agent execution is paused until this folder is trusted.")}</p>
                  <small>
                    {t(
                      "app.trust.inlineNote",
                      "Trusted folders can run agent tools and shell commands in this workspace.",
                    )}
                  </small>
                </div>
                <button
                  type="button"
                  aria-label={t("app.trust.inlineAction", "Trust folder now")}
                  disabled={state.busy}
                  onClick={() => void controller.trustProject()}
                >
                  {t("thread.trust.action", "Trust folder")}
                </button>
              </div>
            ) : null}

            {selectedThread?.mode === "paper" ? (
              <Suspense
                fallback={
                  <LoadingSurface compact>
                    {t("app.loading.workflow", "Loading workflow controls…")}
                  </LoadingSurface>
                }
              >
                <WorkflowComposer
                  enabled={agentExecutionEnabled}
                  busy={state.busy}
                  workflow={latestWorkflow}
                  disabledReason={disabledReason}
                  onPickFile={controller.pickWorkflowFile}
                  onStart={controller.startWorkflow}
                  onRetry={controller.retryWorkflow}
                  onRespond={controller.respondToWorkflow}
                  onInterrupt={() => void controller.interrupt()}
                />
              </Suspense>
            ) : selectedThread ? (
              <SessionFolderContext.Provider value={selectedThread.workspacePath}>
                <Composer
                  key={selectedThread.id}
                  editable={composerEditable}
                  canExecute={agentExecutionEnabled}
                  busy={state.busy}
                  conversationStarted={state.turns.some(
                    (turn) => turn.threadId === selectedThread.id,
                  )}
                  executingTurn={activeTurn}
                  queuedTurns={queuedTurns}
                  runtime={runtime}
                  project={selectedProject}
                  thread={selectedThread}
                  settings={state.settings}
                  goal={state.goal}
                  goalOutcome={state.goalOutcome}
                  goalReviews={state.goalReviews}
                  goalTurns={
                    state.goal
                      ? state.turns.filter(
                          (turn) => turn.goalId === state.goal?.id,
                        )
                      : []
                  }
                  disabledReason={disabledReason}
                  runtimePhase={state.runtime.phase}
                  onRestartRuntime={() => void controller.restartRuntime()}
                  restartLabel={
                    runtime.host?.kind === "browser" ||
                    state.runtime.serverInfo?.serviceInfo?.shutdownScope ===
                      "connection"
                      ? t("runtime.reconnect", "Reconnect")
                      : t("runtime.restart", "Restart service")
                  }
                  transcriptMode={transcript.mode}
                  onTranscriptModeChange={transcript.selectMode}
                  onConfigureModel={() => ui.openSettings("agent-config")}
                  onModelChange={(
                    connectionId,
                    model,
                    reasoningEffort,
                    contextWindow,
                  ) =>
                    void controller.setThreadExecution(
                      connectionId,
                      model,
                      reasoningEffort,
                      contextWindow,
                    )
                  }
                  onAccessPresetChange={controller.setAccessPreset}
                  onSetGoal={controller.setGoal}
                  onPauseGoal={controller.pauseGoal}
                  onResumeGoal={controller.resumeGoal}
                  onContinueGoal={controller.continueGoal}
                  onClearGoal={controller.clearGoal}
                  onConfirmGoalChecks={controller.confirmGoalChecks}
                  onDismissGoalChecks={controller.dismissGoalChecks}
                  onSelectGoalEvidence={(itemId) => {
                    controller.selectItem(itemId);
                    ui.openInspector("details");
                  }}
                  onPickContextFiles={controller.pickContextFiles}
                  recommendations={recommendationSession.recommendations}
                  onAcceptRecommendation={(recommendation) => {
                    recommendationSession.accept(recommendation);
                    // "Open changed file" also reveals the changes surface;
                    // its prompt is already in the draft.
                    if (recommendation.kind === "open-file") {
                      ui.openInspector("changes");
                    }
                  }}
                  onDismissRecommendation={recommendationSession.dismiss}
                  onCommand={runComposerCommand}
                  onSend={controller.sendTurn}
                  steerSupported={steerSupported}
                  onInterrupt={() => void controller.interrupt()}
                  launchIntent={composerIntent}
                  onLaunchIntentConsumed={() => setComposerIntent(null)}
                />
              </SessionFolderContext.Provider>
            ) : null}
          </>
        ) : (
          <Suspense
            fallback={
              <LoadingSurface>
                {t("app.loading.workspace", "Loading workspace…")}
              </LoadingSurface>
            }
          >
            {ui.destination === "lanes" ? (
              <LanesPage
                client={lanesClient}
                onSwitchLane={(threadId) => {
                  void (async () => {
                    if (await ui.navigateTo("threads")) {
                      await controller.selectThread(threadId);
                    }
                  })();
                }}
              />
            ) : ui.destination === "notifications" ? (
              <NotificationInboxPage
                client={inboxClient}
                onOpen={(_entry, link) => openInboxLink(link)}
              />
            ) : ui.destination === "issues" ? (
              <IssuesPage />
            ) : (
              <ManagementWorkspace
                destination={ui.destination}
                runtime={runtime}
                project={selectedProject}
                projects={state.projects}
                threadId={selectedThread?.id ?? null}
                marketplaceRoute={ui.marketplaceRoute}
                onMarketplaceRouteChange={ui.setMarketplaceRoute}
                onSelectProject={(projectId) => {
                  if (projectId === state.selectedProjectId) return;
                  void (async () => {
                    if (await ui.confirmDiscardInspectorDraft()) {
                      await controller.selectProject(projectId);
                    }
                  })();
                }}
                onThreadCreated={controller.registerThread}
                onOpenThread={(threadId) => {
                  void (async () => {
                    if (await ui.navigateTo("threads")) {
                      await controller.selectThread(threadId);
                    }
                  })();
                }}
                onCreateSkill={createSkillThread}
                onOpenSource={(path) => {
                  const root =
                    selectedThread?.workspacePath ??
                    selectedProject?.canonicalPath;
                  if (!root) return;
                  void runtime
                    .openPath(resolveSourcePath(root, path))
                    .catch(() => undefined);
                }}
                onOpenReview={() => {
                  void (async () => {
                    if (await ui.navigateTo("threads")) {
                      ui.openInspector("changes");
                    }
                  })();
                }}
              />
            )}
          </Suspense>
        )}
        {showingThreads && selectedThread ? <ConversationSplitter /> : null}
      </section>

      {reviewFloating ? (
        <div
          className={styles.reviewScrim}
          aria-hidden="true"
          onClick={() => void ui.closeInspector()}
        />
      ) : null}
      {inspectorVisible ? (
        <section
          id={REVIEW_PANEL_ID}
          tabIndex={-1}
          className={styles.reviewPane}
          aria-label={t("app.reviewPanel", "Review panel")}
        >
          <Suspense
            fallback={
              <LoadingSurface>
                {t("app.loading.review", "Loading review…")}
              </LoadingSurface>
            }
          >
            <SidePane
              runtime={runtime}
              thread={selectedThread}
              trusted={selectedProject?.trustState === "trusted"}
              turns={state.turns}
              items={state.items}
              workflows={state.workflows}
              artifacts={state.artifacts}
              settings={state.settings}
              selectedItemId={state.selectedItemId}
              inspectorTab={ui.inspectorTab}
              onSelectItem={controller.selectItem}
              onInspectorTabChange={ui.setInspectorTab}
              onDirtyChange={ui.setInspectorDirty}
              tab={ui.sidePaneTab}
              onTabChange={ui.setSidePaneTab}
              issues={sidePaneIssues}
              onClose={() => void ui.closeInspector()}
              fileOpenRequest={fileOpenRequest}
              onFileOpenHandled={() => setFileOpenRequest(null)}
              initialFile={windowTarget.launchFile}
              onActiveFileChange={windowTarget.recognizeActiveFile}
              onOpenInNewWindow={(path) =>
                openInNewWindow.open({ kind: "file", path })
              }
              openInNewWindowReason={openInNewWindow.disabledReason}
              onOpenSettings={() => ui.openSettings("general")}
            />
          </Suspense>
        </section>
      ) : null}

      <StatusBar
        runtime={state.runtime}
        hostKind={runtime.host?.kind}
        project={selectedProject}
        thread={selectedThread}
        activeTurns={activeTurnCount}
        queuedTurns={queuedTurns.length}
        trailing={
          <NotificationCenter
            center={notifications.center}
            permission={notifications.permission}
            onMarkRead={notifications.markRead}
            onMarkAllRead={notifications.markAllRead}
            onDismiss={notifications.dismiss}
            onClear={notifications.clear}
            onOpen={notifications.open}
            onRequestPermission={notifications.requestPermission}
          />
        }
      />

      {commandPaletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            open
            onClose={() => setCommandPaletteOpen(false)}
            context={commandContext}
            recentThreads={recentThreads}
            onSelectThread={selectThreadFromPalette}
            fileProvider={selectedThread ? paletteFileProvider : undefined}
            onSelectFile={selectedThread ? openFileFromPalette : undefined}
            sessionProvider={paletteSessionProvider}
          />
        </Suspense>
      ) : null}

      {openInNewWindow.notice ? (
        <div
          className={styles.windowNotice}
          role="status"
          aria-live="polite"
          data-window-notice
        >
          <span>{openInNewWindow.notice}</span>
          <button
            type="button"
            onClick={openInNewWindow.dismiss}
            aria-label={t("windows.dismissNotice", "Dismiss window message")}
          >
            ×
          </button>
        </div>
      ) : null}

      {renameTarget ? (
        <RenameThreadDialog
          currentTitle={renameTarget.title}
          busy={state.busy}
          onCancel={() => setRenameTarget(null)}
          onSubmit={async (title) => {
            const target = renameTarget;
            setRenameTarget(null);
            await controller.renameThread(target.id, title);
          }}
        />
      ) : null}

      {shortcutsHelpOpen ? (
        <KeyboardShortcutsDialog onClose={() => setShortcutsHelpOpen(false)} />
      ) : null}

      {handoffOpen ? (
        <Suspense fallback={null}>
          <HandoffDialog
            project={selectedProject}
            thread={selectedThread}
            turns={state.turns}
            items={state.items}
            onClose={() => setHandoffOpen(false)}
            onContinue={
              selectedProject
                ? async (bundle) => {
                    setHandoffOpen(false);
                    if (!(await ui.navigateTo("threads"))) return;
                    const title = `${bundle.session.title || "Handoff"} (continued)`.slice(
                      0,
                      160,
                    );
                    const created = await controller.createThread("code", title);
                    if (!created) return;
                    // The bundle's conversation is shown in the dialog; the new
                    // Session starts from the last request that was carried.
                    const lastPrompt = [...bundle.messages]
                      .reverse()
                      .find((message) => message.role === "user")?.text;
                    if (lastPrompt) {
                      setComposerIntent({
                        threadId: created.id,
                        prompt: lastPrompt,
                        skillIds: [],
                      });
                    }
                  }
                : undefined
            }
          />
        </Suspense>
      ) : null}

      {ui.settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsDialog
            runtime={runtime}
            project={selectedProject}
            settings={state.settings}
            busy={state.busy}
            onRefresh={controller.refreshSettings}
            onUpdate={controller.updateSettings}
            onCreateSkill={createSkillThread}
            onClose={ui.closeSettings}
            // Git & PRs reads the active Session's workspace; other
            // sections ignore it, and without one the section says so.
            threadId={selectedThread?.id ?? null}
            initialSection={ui.settingsInitialSection}
            // Opened from the drawer, its button is hidden once it closes.
            returnFocus={narrow ? navigationButtonRef : undefined}
          />
        </Suspense>
      ) : null}

      {selectedProject &&
      trustPromptFor === selectedProject.id &&
      selectedProject.trustState === "untrusted" ? (
        <TrustFolderDialog
          runtime={runtime}
          project={selectedProject}
          thread={selectedThread}
          settings={state.settings}
          busy={state.busy}
          onCancel={() => setTrustPromptFor(null)}
          onConfirm={() => {
            setTrustPromptFor(null);
            void controller.trustProject();
          }}
        />
      ) : null}
    </main>
  );
}

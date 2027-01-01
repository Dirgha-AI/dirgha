/**
 * Desktop command registry — the single list behind the command palette.
 *
 * Every entry is a real action backed by an existing workspace handler or
 * preference store; nothing here is a stub. Commands that depend on state
 * (an open Session, a trusted folder, the Settings dialog) report
 * availability plus the reason they cannot run, so the palette can show a
 * disabled row instead of silently doing nothing.
 */
import type { Project, Thread, ThreadMode } from "../../generated/app-server";
import type { DesktopDestination, DesktopInspectorTab } from "../../app/useDesktopUi";
import type { ThemePreference } from "../../app/appearance";
import { effectiveKeybinding } from "../../app/settings/keybindings";
import { projectCanExecute } from "../../app/projectPresentation";
import type { TranscriptMode } from "../thread/transcriptMode";
// Metadata only: this module must never reach a settings *component*, or the
// palette drags every Settings page into the eager startup chunk.
import {
  SETTINGS_SECTION_META,
  type SettingsSectionId,
} from "../settings/settingsSectionMeta";

export type CommandGroup =
  | "actions"
  | "navigate"
  | "settings"
  | "appearance"
  | "view";

export interface CommandContext {
  destination: DesktopDestination;
  narrow: boolean;
  busy: boolean;
  settingsOpen: boolean;
  configPath: string | null;
  project: Project | null;
  thread: Thread | null;
  transcriptMode: TranscriptMode;
  theme: ThemePreference;
  hasImportedTheme: boolean;
  fontSize: number;
  clipboardAvailable: boolean;

  navigate(destination: DesktopDestination): void;
  /** Opens (or closes) the command palette; absent on embedded surfaces. */
  openCommandPalette?(): void;
  /** Opens the read-only keyboard shortcuts cheat sheet; absent when embedded. */
  openKeyboardShortcuts?(): void;
  openSettings(section?: SettingsSectionId): void;
  closeSettings(): void;
  createThread(mode?: ThreadMode): void;
  forkThread(): void;
  /** Opens the rename dialog for the selected Session. */
  renameThread(): void;
  archiveThread(): void;
  deleteThread(): void;
  openProject(): void;
  trustProject(): void;
  restartRuntime(): void;
  toggleInspector(): void;
  openInspector(tab: DesktopInspectorTab): void;
  toggleSidebar(): void;
  toggleThreadExpanded(): void;
  setTranscriptMode(mode: TranscriptMode): void;
  setTheme(theme: ThemePreference): void;
  resetAppearance(): void;
  setFontSize(size: number): void;
  copyText(text: string): void;
  openConfigFile(): void;
  /** Opens the "Continue on another device" handoff dialog. */
  openHandoff(): void;
  /** Downloads the selected Session transcript as Markdown or JSON. */
  exportTranscript?(format: "md" | "json"): void;
  canOpenInNewWindow: boolean;
  /** Stated reason the action is unavailable (web single-window build). */
  openInNewWindowReason: string | null;
  openCurrentSessionInNewWindow(): void;
}

export interface CommandDefinition {
  id: string;
  title: string;
  /** Optional i18n key; when present the palette renders `t(key, title)`. */
  titleKey?: string;
  group: CommandGroup;
  keywords?: readonly string[];
  run(context: CommandContext): void | Promise<void>;
  /** Defaults to always available. */
  when?(context: CommandContext): boolean;
  /** Explains why `when` returned false; shown on the disabled row. */
  disabledReason?(context: CommandContext): string;
}

export interface ResolvedCommand {
  id: string;
  title: string;
  titleKey?: string;
  group: CommandGroup;
  keywords: readonly string[];
  keybinding?: string;
  available: boolean;
  disabledReason: string | null;
  run(): void | Promise<void>;
}

const DESTINATIONS: readonly {
  id: DesktopDestination;
  labelKey: string;
  label: string;
  keywords: readonly string[];
}[] = [
  { id: "threads", labelKey: "sidebar.threads", label: "Threads", keywords: ["sessions", "conversations"] },
  { id: "automations", labelKey: "sidebar.automations", label: "Automations", keywords: ["routines", "schedules"] },
  { id: "skills", labelKey: "sidebar.skills", label: "Skills", keywords: ["capabilities"] },
  { id: "plugins", labelKey: "sidebar.plugins", label: "Plugins", keywords: ["extensions"] },
  { id: "extensions", labelKey: "sidebar.extensions", label: "Extensions", keywords: ["install", "permissions", "capabilities"] },
  { id: "mcp", labelKey: "sidebar.mcp", label: "MCP", keywords: ["servers", "tools"] },
  { id: "agents", labelKey: "sidebar.agents", label: "Agents", keywords: ["avatars", "teams", "inbox"] },
  { id: "tasks", labelKey: "sidebar.tasks", label: "Task manager", keywords: ["agents", "roots", "spawn", "stop"] },
  { id: "wiki", labelKey: "sidebar.wiki", label: "Repo wiki", keywords: ["docs", "documentation", "modules"] },
  { id: "science", labelKey: "sidebar.science", label: "Science", keywords: ["workbench", "runs"] },
  { id: "control-plane", labelKey: "sidebar.controlPlane", label: "Control Plane", keywords: ["workspace", "api"] },
  { id: "enterprise", labelKey: "sidebar.enterprise", label: "Enterprise", keywords: ["identity", "policy", "members", "billing", "audit"] },
  { id: "evidence", labelKey: "sidebar.evidence", label: "Evidence", keywords: ["receipts", "bundles"] },
  { id: "issues", labelKey: "sidebar.issues", label: "Issues", keywords: ["findings"] },
  { id: "notifications", labelKey: "sidebar.notifications", label: "Notifications", keywords: ["inbox", "alerts", "unread", "approvals"] },
];

const INSPECTOR_TABS: readonly {
  id: DesktopInspectorTab;
  title: string;
  keywords: readonly string[];
}[] = [
  { id: "changes", title: "Show changes", keywords: ["diff", "review", "git"] },
  { id: "files", title: "Show files", keywords: ["editor", "explorer"] },
  { id: "verify", title: "Show verification", keywords: ["verify", "evidence", "bundle"] },
  { id: "artifacts", title: "Show artifacts", keywords: ["outputs", "preview"] },
  { id: "tests", title: "Show tests", keywords: ["checks"] },
  { id: "checkpoints", title: "Show checkpoints", keywords: ["restore", "snapshot"] },
  { id: "terminal", title: "Show terminal", keywords: ["shell", "console"] },
  { id: "details", title: "Show details", keywords: ["item", "inspector"] },
];

const THEME_LABELS: Record<ThemePreference, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
  paper: "Paper",
  midnight: "Midnight",
  sand: "Sand",
  "sand-dark": "Sand Dark",
  contrast: "High Contrast",
  imported: "Imported",
};

const TRANSCRIPT_LABELS: Record<TranscriptMode, string> = {
  normal: "Normal",
  verbose: "Verbose",
  summary: "Summary",
};

function noProjectReason(): string {
  return "Open a project first.";
}

function busyReason(): string {
  return "Wait for the current operation to finish.";
}

function sessionReason(): string {
  return "Open a Session first.";
}

function canCreateThread(context: CommandContext): boolean {
  return Boolean(
    context.project &&
      projectCanExecute(context.project) &&
      !context.busy,
  );
}

function createThreadReason(context: CommandContext): string {
  if (context.busy) return busyReason();
  if (!context.project) return noProjectReason();
  return "The original folder is unavailable. This Session remains readable.";
}

function canActOnThread(context: CommandContext): boolean {
  return Boolean(context.thread && !context.busy);
}

function threadActionReason(context: CommandContext): string {
  if (context.busy) return busyReason();
  return sessionReason();
}

function canOpenSessionWindow(context: CommandContext): boolean {
  return Boolean(
    context.thread && context.canOpenInNewWindow && !context.busy,
  );
}

function openSessionWindowReason(context: CommandContext): string {
  if (!context.canOpenInNewWindow) {
    return (
      context.openInNewWindowReason ??
      "This build manages a single window."
    );
  }
  if (context.busy) return busyReason();
  return sessionReason();
}

function canArchiveThread(context: CommandContext): boolean {
  return Boolean(
    canActOnThread(context) &&
      context.thread &&
      context.thread.status !== "running" &&
      context.thread.status !== "waiting",
  );
}

function archiveThreadReason(context: CommandContext): string {
  if (context.busy) return busyReason();
  if (!context.thread) return sessionReason();
  return "Stop active work before archiving or deleting this Session.";
}

function canUseReviewPanel(context: CommandContext): boolean {
  return Boolean(context.destination === "threads" && context.thread);
}

function reviewPanelReason(context: CommandContext): string {
  if (context.destination !== "threads") {
    return "Switch to Sessions to use the review panel.";
  }
  return sessionReason();
}

function canCopySession(context: CommandContext): boolean {
  return Boolean(context.clipboardAvailable && context.thread);
}

function copySessionReason(context: CommandContext): string {
  if (!context.clipboardAvailable) return "Clipboard is not available in this window.";
  return sessionReason();
}

function canCopyWorkspace(context: CommandContext): boolean {
  return Boolean(
    context.clipboardAvailable && (context.thread || context.project),
  );
}

function copyWorkspaceReason(context: CommandContext): string {
  if (!context.clipboardAvailable) return "Clipboard is not available in this window.";
  return "Open a project or Session first.";
}

function canCopyConfig(context: CommandContext): boolean {
  return Boolean(context.clipboardAvailable && context.configPath);
}

function copyConfigReason(context: CommandContext): string {
  if (!context.clipboardAvailable) return "Clipboard is not available in this window.";
  return "Settings have not loaded a configuration path yet.";
}

const DESTINATION_COMMANDS: CommandDefinition[] = DESTINATIONS.map(
  (destination) => ({
    id: `nav.${destination.id}`,
    title: destination.label,
    titleKey: destination.labelKey,
    group: "navigate",
    keywords: ["go to", "open", ...destination.keywords],
    run: (context) => context.navigate(destination.id),
  }),
);

const SETTINGS_COMMANDS: CommandDefinition[] = SETTINGS_SECTION_META.map(
  (section) => ({
    id: `settings.${section.id}`,
    title: section.label,
    titleKey: section.labelKey,
    group: "settings",
    keywords: ["settings", "preferences", "configure", section.id],
    run: (context) => context.openSettings(section.id),
    when: () => section.availability === "available",
    disabledReason: () => "Not available in Desktop settings yet.",
  }),
);

const THEME_COMMANDS: CommandDefinition[] = (
  Object.keys(THEME_LABELS) as ThemePreference[]
).map((theme) => ({
  id: `appearance.theme.${theme}`,
  title: `Use ${THEME_LABELS[theme]} theme`,
  group: "appearance",
  keywords: ["theme", "appearance", "palette", "color", theme, THEME_LABELS[theme]],
  run: (context) => context.setTheme(theme),
  when: (context) => theme !== "imported" || context.hasImportedTheme,
  disabledReason: () => "No imported theme is available yet.",
}));

const TRANSCRIPT_COMMANDS: CommandDefinition[] = (
  Object.keys(TRANSCRIPT_LABELS) as TranscriptMode[]
).map((mode) => ({
  id: `view.transcript.${mode}`,
  title: `Transcript: ${TRANSCRIPT_LABELS[mode]}`,
  group: "view",
  keywords: ["transcript", "detail", "verbosity", mode],
  run: (context) => context.setTranscriptMode(mode),
}));

const INSPECTOR_COMMANDS: CommandDefinition[] = INSPECTOR_TABS.map((tab) => ({
  id: `view.inspector.${tab.id}`,
  title: tab.title,
  group: "view",
  keywords: ["review", "inspector", "panel", ...tab.keywords],
  run: (context) => context.openInspector(tab.id),
  when: canUseReviewPanel,
  disabledReason: reviewPanelReason,
}));

export const COMMANDS: readonly CommandDefinition[] = [
  ...DESTINATION_COMMANDS,
  {
    id: "nav.command-palette",
    title: "Open command palette",
    group: "navigate",
    keywords: ["search", "commands", "actions", "palette"],
    run: (context) => context.openCommandPalette?.(),
    when: (context) => Boolean(context.openCommandPalette),
    disabledReason: () => "The command palette is not available in this surface.",
  },
  {
    id: "nav.settings",
    title: "Open Settings",
    group: "navigate",
    keywords: ["settings", "preferences"],
    run: (context) => context.openSettings(),
  },
  {
    id: "nav.keyboard-shortcuts",
    title: "Show keyboard shortcuts",
    group: "navigate",
    keywords: ["shortcuts", "keys", "help", "cheat sheet", "reference"],
    run: (context) => context.openKeyboardShortcuts?.(),
    when: (context) => Boolean(context.openKeyboardShortcuts),
    disabledReason: () => "Shortcut help is not available in this surface.",
  },

  ...SETTINGS_COMMANDS,

  {
    id: "action.new-thread",
    title: "New thread",
    group: "actions",
    keywords: ["new session", "create thread", "start"],
    run: (context) => context.createThread("code"),
    when: canCreateThread,
    disabledReason: createThreadReason,
  },
  {
    id: "action.new-paper",
    title: "New Paper2Code run",
    group: "actions",
    keywords: ["new paper", "workflow", "research"],
    run: (context) => context.createThread("paper"),
    when: canCreateThread,
    disabledReason: createThreadReason,
  },
  {
    id: "action.open-session-window",
    title: "Open current session in new window",
    group: "actions",
    keywords: ["window", "new window", "detach", "session"],
    run: (context) => context.openCurrentSessionInNewWindow(),
    when: canOpenSessionWindow,
    disabledReason: openSessionWindowReason,
  },
  {
    id: "action.fork-thread",
    title: "Fork current Session",
    group: "actions",
    keywords: ["branch", "duplicate thread"],
    run: (context) => context.forkThread(),
    when: canActOnThread,
    disabledReason: threadActionReason,
  },
  {
    id: "action.rename-thread",
    title: "Rename current Session",
    group: "actions",
    keywords: ["title", "thread"],
    run: (context) => context.renameThread(),
    when: canActOnThread,
    disabledReason: threadActionReason,
  },
  {
    id: "action.archive-thread",
    title: "Archive current Session",
    group: "actions",
    keywords: ["hide", "thread"],
    run: (context) => context.archiveThread(),
    when: canArchiveThread,
    disabledReason: archiveThreadReason,
  },
  {
    id: "action.delete-thread",
    title: "Delete current Session",
    group: "actions",
    keywords: ["remove", "thread", "permanent"],
    run: (context) => context.deleteThread(),
    when: canArchiveThread,
    disabledReason: archiveThreadReason,
  },
  {
    id: "action.open-project",
    title: "Open project folder",
    group: "actions",
    keywords: ["workspace", "folder", "directory"],
    run: (context) => context.openProject(),
    when: (context) => !context.busy,
    disabledReason: busyReason,
  },
  {
    id: "action.trust-project",
    title: "Trust this folder",
    group: "actions",
    keywords: ["project", "permission", "untrusted"],
    run: (context) => context.trustProject(),
    when: (context) =>
      Boolean(
        context.project &&
          context.project.trustState !== "trusted" &&
          !context.busy,
      ),
    disabledReason: (context) => {
      if (context.busy) return busyReason();
      if (!context.project) return noProjectReason();
      return "This folder is already trusted.";
    },
  },
  {
    id: "action.restart-runtime",
    title: "Restart local app server",
    group: "actions",
    keywords: ["daemon", "runtime", "reconnect"],
    run: (context) => context.restartRuntime(),
    when: (context) => !context.busy,
    disabledReason: busyReason,
  },
  {
    id: "action.close-settings",
    title: "Close Settings",
    group: "actions",
    keywords: ["dismiss", "preferences"],
    run: (context) => context.closeSettings(),
    when: (context) => context.settingsOpen,
    disabledReason: () => "Settings are not open.",
  },

  {
    id: "action.copy-session-id",
    title: "Copy Session ID",
    group: "actions",
    keywords: ["clipboard", "thread id"],
    run: (context) => {
      if (context.thread) context.copyText(context.thread.id);
    },
    when: canCopySession,
    disabledReason: copySessionReason,
  },
  {
    id: "action.handoff-session",
    title: "Continue on another device",
    group: "actions",
    keywords: ["handoff", "another device", "export", "import", "transfer"],
    run: (context) => context.openHandoff(),
    when: (context) => Boolean(context.thread && !context.busy),
    disabledReason: (context) =>
      context.busy ? busyReason() : sessionReason(),
  },
  {
    id: "action.export-transcript-md",
    title: "Export transcript as Markdown",
    group: "actions",
    keywords: ["export", "transcript", "download", "markdown", "save"],
    run: (context) => context.exportTranscript?.("md"),
    when: (context) => Boolean(context.thread),
    disabledReason: (context) =>
      context.busy ? busyReason() : sessionReason(),
  },
  {
    id: "action.export-transcript-json",
    title: "Export transcript as JSON",
    group: "actions",
    keywords: ["export", "transcript", "download", "json", "save"],
    run: (context) => context.exportTranscript?.("json"),
    when: (context) => Boolean(context.thread),
    disabledReason: (context) =>
      context.busy ? busyReason() : sessionReason(),
  },
  {
    id: "action.copy-workspace-path",
    title: "Copy workspace path",
    group: "actions",
    keywords: ["clipboard", "folder", "directory"],
    run: (context) => {
      const path = context.thread?.workspacePath ?? context.project?.canonicalPath;
      if (path) context.copyText(path);
    },
    when: canCopyWorkspace,
    disabledReason: copyWorkspaceReason,
  },
  {
    id: "action.copy-config-path",
    title: "Copy configuration path",
    group: "actions",
    keywords: ["clipboard", "settings", "config"],
    run: (context) => {
      if (context.configPath) context.copyText(context.configPath);
    },
    when: canCopyConfig,
    disabledReason: copyConfigReason,
  },
  {
    id: "action.open-config-file",
    title: "Open configuration file",
    group: "actions",
    keywords: ["settings", "config", "edit"],
    run: (context) => context.openConfigFile(),
    when: (context) => Boolean(context.configPath),
    disabledReason: () => "Settings have not loaded a configuration path yet.",
  },

  {
    id: "view.toggle-inspector",
    title: "Toggle review panel",
    group: "view",
    keywords: ["inspector", "side pane", "review"],
    run: (context) => context.toggleInspector(),
    when: canUseReviewPanel,
    disabledReason: reviewPanelReason,
  },
  ...INSPECTOR_COMMANDS,
  {
    id: "view.toggle-sidebar",
    title: "Toggle navigation pane",
    group: "view",
    keywords: ["sidebar", "collapse", "expand"],
    run: (context) => context.toggleSidebar(),
    when: (context) => !context.narrow,
    disabledReason: () => "The navigation pane is a drawer at this window width.",
  },
  {
    id: "view.toggle-thread-expanded",
    title: "Toggle expanded Session view",
    group: "view",
    keywords: ["conversation", "focus", "pane"],
    run: (context) => context.toggleThreadExpanded(),
    when: (context) => context.destination === "threads" && !context.narrow,
    disabledReason: (context) =>
      context.narrow
        ? "The expanded Session view is not available at this width."
        : "Switch to Sessions to expand the conversation.",
  },
  {
    id: "view.transcript-cycle",
    title: "Cycle transcript detail",
    group: "view",
    keywords: ["transcript", "verbosity", "detail"],
    run: (context) => {
      const order: TranscriptMode[] = ["normal", "verbose", "summary"];
      const next = order[(order.indexOf(context.transcriptMode) + 1) % order.length];
      context.setTranscriptMode(next);
    },
  },
  ...TRANSCRIPT_COMMANDS,

  ...THEME_COMMANDS,
  {
    id: "appearance.reset",
    title: "Reset appearance",
    group: "appearance",
    keywords: ["theme", "font", "defaults", "width"],
    run: (context) => context.resetAppearance(),
  },
  {
    id: "appearance.font-increase",
    title: "Increase font size",
    group: "appearance",
    keywords: ["text", "zoom", "appearance"],
    run: (context) => context.setFontSize(Math.min(22, context.fontSize + 1)),
    when: (context) => context.fontSize < 22,
    disabledReason: () => "Font size is already at its maximum (22px).",
  },
  {
    id: "appearance.font-decrease",
    title: "Decrease font size",
    group: "appearance",
    keywords: ["text", "zoom", "appearance"],
    run: (context) => context.setFontSize(Math.max(11, context.fontSize - 1)),
    when: (context) => context.fontSize > 11,
    disabledReason: () => "Font size is already at its minimum (11px).",
  },
];

export function resolveCommands(
  context: CommandContext,
): ResolvedCommand[] {
  return COMMANDS.map((definition) => {
    const available = definition.when ? definition.when(context) : true;
    const disabledReason = available
      ? null
      : (definition.disabledReason?.(context) ?? "Not available right now.");
    return {
      id: definition.id,
      title: definition.title,
      titleKey: definition.titleKey,
      group: definition.group,
      keywords: definition.keywords ?? [],
      // One source of truth: the chord the keybinding editor resolved for
      // this command, including a user's override, or nothing when the
      // command has no shortcut. Registry literals are gone on purpose.
      keybinding: effectiveKeybinding(definition.id),
      available,
      disabledReason,
      run: () => definition.run(context),
    };
  });
}

export const RECENT_COMMANDS_STORAGE_KEY =
  "deepcode.desktop.recentCommands.v1";
const MAX_RECENT_COMMANDS = 6;

/** Read the recently run command ids, dropping anything malformed. */
export function readRecentCommandIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY) ?? "[]",
    );
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed.filter(
          (value): value is string =>
            typeof value === "string" && value.length > 0,
        ),
      ),
    ).slice(0, MAX_RECENT_COMMANDS);
  } catch {
    return [];
  }
}

/** Remember one command id at the front of the recents list. */
export function rememberRecentCommand(
  id: string,
  current: readonly string[] = readRecentCommandIds(),
): string[] {
  const next = [id, ...current.filter((candidate) => candidate !== id)].slice(
    0,
    MAX_RECENT_COMMANDS,
  );
  try {
    localStorage.setItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private storage modes may reject writes; the in-memory list still works.
  }
  return next;
}

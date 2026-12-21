import {
  Bell,
  Blocks,
  ChevronRight,
  Cable,
  Building2,
  BookOpen,
  FlaskConical,
  Folder,
  FolderClock,
  FolderOpen,
  ClipboardList,
  FileJson,
  GitBranch,
  Inbox,
  ListChecks,
  MessageSquare,
  Plus,
  Puzzle,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  WandSparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import {
  isRecoveredHistoryProject,
  projectCanExecute,
} from "../../app/projectPresentation";
import type { Project, Thread } from "../../generated/app-server";
import type { DesktopDestination } from "../../app/useDesktopUi";
import { parseChord } from "../../app/settings/chords";
import {
  effectiveChord,
  matchesKeybinding,
} from "../../app/settings/keybindings";
import type { SidecarStatus } from "../../rpc/contracts";
import { isMacPlatform, modKey } from "../../platform/modKey";
import { runtimePhaseLabel } from "./runtimePhaseLabel";
import { SessionTree } from "./SessionTree";
import { matchesThreadQuery } from "./sessionTree.logic";
import { useProjectDisclosure } from "./useProjectDisclosure";
import { ScopeSelector } from "../scope/ScopeSelector";
import { useTranslation } from "react-i18next";

import styles from "./DesktopSidebar.module.css";

interface DesktopSidebarProps {
  /** The element id the narrow layout's menu button controls. */
  id?: string;
  /** On a narrow window the sidebar is a drawer, open or closed. */
  drawer?: "open" | "closed";
  /** Behind a panel that holds the keyboard (the floating review panel). */
  inert?: boolean;
  /** Retained for callers; the palette chord is owned by the shell dispatcher. */
  onRevealDrawer?(): void;
  onCloseDrawer?(): void;
  projects: Project[];
  threads: Thread[];
  selectedProjectId: string | null;
  selectedThreadId: string | null;
  query: string;
  busy: boolean;
  runtime: SidecarStatus;
  destination: DesktopDestination;
  settingsOpen: boolean;
  onOpenCommandPalette?(): void;
  onDestination(destination: DesktopDestination): void;
  onOpenSettings(): void;
  onQueryChange(query: string): void;
  onOpenProject(): void;
  onSelectProject(projectId: string): void;
  onCreateThread(): void;
  onSelectThread(threadId: string): void;
  onRenameThread(threadId: string, title: string): Promise<void>;
  onArchiveThread(threadId: string): Promise<void>;
  onDeleteThread(threadId: string): Promise<void>;
  onOpenInNewWindow?(threadId: string): void;
  openInNewWindowReason?: string | null;
}

interface SidebarProjectGroup {
  key: string;
  project: Project | null;
  displayName: string;
  description: string;
  threads: Thread[];
  /** The query the tree applies: empty when the project name itself matches. */
  query: string;
  active: boolean;
}

function projectMatchesQuery(
  project: Project,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return [project.displayName, project.canonicalPath]
    .join("\n")
    .toLocaleLowerCase()
    .includes(normalizedQuery);
}

function projectDescription(project: Project): string {
  const segments = project.canonicalPath.split("/").filter(Boolean);
  if (segments.length < 2) return project.canonicalPath;
  return `…/${segments.slice(-2).join("/")}`;
}

/**
 * Translate a bound command chord into the ARIA `aria-keyshortcuts` syntax
 * (`Control+N`; `Meta+N` on macOS). Returns undefined when the command has no
 * valid binding, so an attribute is never invented.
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

export function DesktopSidebar({
  projects,
  threads,
  selectedProjectId,
  selectedThreadId,
  query,
  busy,
  runtime,
  destination,
  settingsOpen,
  onOpenCommandPalette,
  onDestination,
  onOpenSettings,
  onQueryChange,
  onOpenProject,
  onSelectProject,
  onCreateThread,
  onSelectThread,
  onRenameThread,
  onArchiveThread,
  onDeleteThread,
  onOpenInNewWindow,
  openInNewWindowReason,
  id,
  drawer,
  inert,
  onCloseDrawer,
}: DesktopSidebarProps) {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const newThreadShortcut = ariaShortcutFor("action.new-thread");
  const paletteShortcut = ariaShortcutFor("nav.command-palette");
  const settingsShortcut = ariaShortcutFor("nav.settings");
  const openProjectShortcut = ariaShortcutFor("action.open-project");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const selectedProject =
    projects.find((project) => project.id === selectedProjectId) ?? null;
  const canCreateThread = projectCanExecute(selectedProject);
  const projectGroups = useMemo<SidebarProjectGroup[]>(() => {
    const recoveredProjectIds = new Set(
      projects
        .filter(isRecoveredHistoryProject)
        .map((project) => project.id),
    );
    const regularGroups: SidebarProjectGroup[] = projects
      .filter((project) => !recoveredProjectIds.has(project.id))
      .map((project) => {
        const projectThreads = threads.filter(
          (thread) => thread.projectId === project.id,
        );
        const wholeProjectMatches = projectMatchesQuery(
          project,
          normalizedQuery,
        );
        return {
          key: project.id,
          project,
          displayName: project.displayName,
          description: projectDescription(project),
          threads: projectThreads,
          query: wholeProjectMatches ? "" : normalizedQuery,
          active: project.id === selectedProjectId,
        };
      })
      .filter(
        (group) =>
          !normalizedQuery ||
          group.query === "" ||
          group.threads.some((thread) =>
            matchesThreadQuery(thread, normalizedQuery),
          ),
      );

    const recoveredProjects = projects.filter(isRecoveredHistoryProject);
    const recoveredThreads = threads.filter((thread) =>
      recoveredProjectIds.has(thread.projectId),
    );
    if (recoveredThreads.length > 0) {
      const recoveredMatches = recoveredProjects.some((project) =>
        projectMatchesQuery(project, normalizedQuery),
      );
      const recoveredGroup: SidebarProjectGroup = {
        key: "recovered-history",
        project: null,
        displayName: t("sidebar.previousSessions", "Previous Sessions"),
        description: t("sidebar.folderUnavailable", "Original folders unavailable"),
        threads: recoveredThreads,
        query: recoveredMatches ? "" : normalizedQuery,
        active: recoveredThreads.some(
          (thread) => thread.projectId === selectedProjectId,
        ),
      };
      if (
        !normalizedQuery ||
        recoveredGroup.query === "" ||
        recoveredThreads.some((thread) =>
          matchesThreadQuery(thread, normalizedQuery),
        )
      ) {
        regularGroups.push(recoveredGroup);
      }
    }
    return regularGroups;
  }, [normalizedQuery, projects, selectedProjectId, t, threads]);
  const activeGroupKey =
    projectGroups.find((group) => group.active)?.key ?? null;
  const disclosure = useProjectDisclosure(activeGroupKey);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      // Behind a panel that holds the keyboard, the sidebar takes no shortcut.
      // Like the shell dispatcher, ignore repeats, IME composition and chords
      // an inner surface already claimed.
      if (
        inert ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat
      ) {
        return;
      }
      // New Session is the sidebar's own chord (it is not in the shell
      // dispatcher). The command palette chord is deliberately absent here:
      // `useCommandKeybindings` is its single owner, so Ctrl/Cmd+K always
      // opens the palette instead of racing this listener for the search field.
      if (
        matchesKeybinding(event, "action.new-thread") &&
        canCreateThread &&
        !busy
      ) {
        event.preventDefault();
        onCreateThread();
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [busy, canCreateThread, inert, onCreateThread]);

  return (
    <aside
      id={id}
      className={styles.sidebar}
      aria-label={t("sidebar.label", "Projects and Sessions")}
      data-drawer={drawer}
      inert={inert}
    >
      <div className={styles.brandRow}>
        <span className={styles.brandMark} aria-hidden="true">
          {/* Three rules stepping inward: nesting, and so depth. The tile takes
              its fill from --text-primary and the mark from --text-inverse, so
              the pair swaps itself in the dark theme. */}
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4.75 7.5h14.5" opacity="1" />
            <path d="M9 12h10.25" opacity="0.72" />
            <path d="M13.25 16.5h6" opacity="0.44" />
          </svg>
        </span>
        <span className={styles.brandCopy}>
          <strong>Dirgha</strong>
          <small>{t("sidebar.localAgent", "Local agent")}</small>
        </span>
        {drawer ? (
          // A phone has no Escape key, and the menu button is behind the drawer.
          <button
            className={styles.drawerClose}
            type="button"
            onClick={onCloseDrawer}
            aria-label={t("sidebar.closeNavigation", "Close navigation")}
          >
            <X size={16} />
          </button>
        ) : null}
      </div>

      {destination === "threads" ? (
        <>
          <button
            className={styles.newThread}
            type="button"
            onClick={onCreateThread}
            disabled={busy || !canCreateThread}
            aria-keyshortcuts={newThreadShortcut}
          >
            <Plus size={16} strokeWidth={1.9} />
            {t("sidebar.newThread", "New Session")}
            <kbd>{modKey()}N</kbd>
          </button>

          <label className={styles.search}>
            <Search size={16} strokeWidth={1.8} aria-hidden="true" />
            <span className={styles.srOnly}>{t("sidebar.searchSessions", "Search Sessions")}</span>
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  // Clear and leave the field without also dismissing an
                  // outer layer (Settings, a drawer, a dialog).
                  event.preventDefault();
                  event.stopPropagation();
                  onQueryChange("");
                  event.currentTarget.blur();
                }
              }}
              placeholder={t("sidebar.searchSessions", "Search Sessions")}
              spellCheck={false}
            />
          </label>
        </>
      ) : null}

      <ScopeSelector
        projects={projects}
        selectedProjectId={selectedProjectId}
        onSelectProject={onSelectProject}
      />

      <nav className={styles.destinations} aria-label={t("sidebar.destinations", "Dirgha destinations")}>
        <button
          type="button"
          data-active={destination === "threads"}
          onClick={() => onDestination("threads")}
        >
          <MessageSquare size={16} />
          {t("sidebar.threads", "Sessions")}
        </button>
        <button
          type="button"
          data-active={destination === "automations"}
          onClick={() => onDestination("automations")}
        >
          <Sparkles size={16} />
          {t("sidebar.automations", "Automations")}
        </button>
        <button
          type="button"
          data-active={destination === "skills"}
          onClick={() => onDestination("skills")}
        >
          <WandSparkles size={16} />
          {t("sidebar.skills", "Skills")}
        </button>
        <button
          type="button"
          data-active={destination === "plugins"}
          onClick={() => onDestination("plugins")}
        >
          <Puzzle size={16} />
          {t("sidebar.plugins", "Plugins")}
        </button>
        <button
          type="button"
          data-active={destination === "extensions"}
          onClick={() => onDestination("extensions")}
        >
          <Blocks size={16} />
          {t("sidebar.extensions", "Extensions")}
        </button>
        <button
          type="button"
          data-active={destination === "mcp"}
          onClick={() => onDestination("mcp")}
        >
          <Cable size={16} />
          {t("sidebar.mcp", "MCP")}
        </button>
        <button
          type="button"
          data-active={destination === "agents"}
          onClick={() => onDestination("agents")}
        >
          <Inbox size={16} />
          {t("sidebar.agents", "Agent inbox")}
        </button>
        <button
            type="button"
          data-active={destination === "tasks"}
          onClick={() => onDestination("tasks")}
        >
          <ClipboardList size={16} />
          {t("sidebar.tasks", "Task manager")}
        </button>
        <button
          type="button"
          data-active={destination === "wiki"}
          onClick={() => onDestination("wiki")}
        >
          <BookOpen size={16} />
          {t("sidebar.wiki", "Repo wiki")}
        </button>
        <button
          type="button"
          data-active={destination === "science"}
          onClick={() => onDestination("science")}
        >
          <FlaskConical size={16} />
          {t("sidebar.science", "Science runs")}
        </button>
        <button
          type="button"
          data-active={destination === "control-plane"}
          onClick={() => onDestination("control-plane")}
        >
          <ShieldCheck size={16} />
          {t("sidebar.controlPlane", "Control plane")}
        </button>
        <button
          type="button"
          data-active={destination === "enterprise"}
          onClick={() => onDestination("enterprise")}
        >
          <Building2 size={16} />
          {t("sidebar.enterprise", "Enterprise")}
        </button>
        <button
          type="button"
          data-active={destination === "evidence"}
          onClick={() => onDestination("evidence")}
        >
          <FileJson size={16} />
          {t("sidebar.evidence", "Evidence")}
        </button>
        <button
          type="button"
          data-active={destination === "issues"}
          onClick={() => onDestination("issues")}
        >
          <ListChecks size={16} />
          {t("sidebar.issues", "Issues")}
        </button>
        <button
          type="button"
          data-active={destination === "notifications"}
          onClick={() => onDestination("notifications")}
        >
          <Bell size={16} />
          {t("sidebar.notifications", "Notifications")}
        </button>
        <button
          type="button"
          data-active={destination === "lanes"}
          onClick={() => onDestination("lanes")}
        >
          <GitBranch size={16} />
          {t("sidebar.lanes", "Worktree lanes")}
        </button>
        {onOpenCommandPalette ? (
          // No aria-label here: the accessible name is the visible label plus
          // the shortcut hint, so the two cannot drift apart (WCAG 2.5.3).
          <button
            type="button"
            onClick={onOpenCommandPalette}
            title={`${modKey()}K`}
            aria-keyshortcuts={paletteShortcut}
          >
            <Search size={16} />
            {t("sidebar.commandPalette", "Command palette")}
            <kbd className={styles.shortcutHint}>{modKey()}K</kbd>
          </button>
        ) : null}
        <button
          type="button"
          data-active={settingsOpen}
          onClick={onOpenSettings}
          aria-keyshortcuts={settingsShortcut}
        >
          <Settings size={16} />
          {t("sidebar.settings", "Settings")}
        </button>
      </nav>

      <div className={styles.sectionHeading}>
        <span>{t("sidebar.projects", "Projects")}</span>
        <button
          type="button"
          onClick={onOpenProject}
          disabled={busy}
          aria-label={t("sidebar.openProject", "Open project folder")}
          aria-keyshortcuts={openProjectShortcut}
          title={t("sidebar.openProject", "Open project folder")}
        >
          <Plus size={16} />
        </button>
      </div>

      <nav className={styles.projectList} aria-label={t("sidebar.sessionHistory", "Session history")}>
        {projects.length === 0 ? (
          <button className={styles.emptyProject} type="button" onClick={onOpenProject} aria-keyshortcuts={openProjectShortcut}>
            <FolderOpen size={18} />
            <span>
              <strong>{t("sidebar.openFolder", "Open a local folder")}</strong>
              <small>{t("sidebar.openFolderHint", "Your CLI Sessions will appear here.")}</small>
            </span>
          </button>
        ) : normalizedQuery && projectGroups.length === 0 ? (
          <div className={styles.noResults}>
            <Search size={16} />
            <strong>{t("sidebar.noResults", "No matching Sessions")}</strong>
            <small>{t("sidebar.noResultsHint", "Search by title, project, or workspace path.")}</small>
          </div>
        ) : (
          projectGroups.map((group) => {
            const project = group.project;
            const expanded =
              Boolean(normalizedQuery) || disclosure.isExpanded(group.key);
            return (
              <section className={styles.projectGroup} key={group.key}>
                <button
                  type="button"
                  className={styles.projectButton}
                  data-active={group.active}
                  data-static={!project || undefined}
                  aria-expanded={expanded}
                  aria-controls={`project-sessions-${group.key}`}
                  onClick={() => {
                    if (project && project.id !== selectedProjectId) {
                      disclosure.expand(group.key);
                      onSelectProject(project.id);
                    } else {
                      disclosure.toggle(group.key);
                    }
                  }}
                  title={project?.canonicalPath ?? group.description}
                >
                  <ChevronRight
                    size={14}
                    className={styles.disclosure}
                    aria-hidden="true"
                  />
                  {project ? (
                    group.active ? (
                      <FolderOpen size={16} />
                    ) : (
                      <Folder size={16} />
                    )
                  ) : (
                    <FolderClock size={16} />
                  )}
                  <strong>{group.displayName}</strong>
                  {project?.trustState === "untrusted" ? (
                    <ShieldAlert
                      size={14}
                      className={styles.untrusted}
                      aria-label={t("sidebar.projectUntrusted", "Project not trusted")}
                    />
                  ) : null}
                </button>

                <ProjectSessions
                  id={`project-sessions-${group.key}`}
                  expanded={expanded}
                  threads={group.threads}
                  query={group.query}
                  selectedThreadId={selectedThreadId}
                  busy={busy}
                  onSelectThread={(threadId) => {
                    disclosure.expand(group.key);
                    onSelectThread(threadId);
                  }}
                  onRenameThread={onRenameThread}
                  onArchiveThread={onArchiveThread}
                  onDeleteThread={onDeleteThread}
                  onOpenInNewWindow={onOpenInNewWindow}
                  openInNewWindowReason={openInNewWindowReason}
                />
              </section>
            );
          })
        )}
      </nav>

      <footer className={styles.footer}>
        <Sparkles size={14} aria-hidden="true" />
        <span>
          <strong>{runtimePhaseLabel(runtime.phase, t)}</strong>
          <small>{t("sidebar.sharedHistory", "Shared Session history")}</small>
        </span>
        <span className={styles.runtimeDot} data-phase={runtime.phase} aria-hidden="true" />
      </footer>
    </aside>
  );
}

const SESSION_TREE_PREVIEW_LIMIT = 6;

interface ProjectSessionsProps {
  id: string;
  expanded: boolean;
  threads: Thread[];
  query: string;
  selectedThreadId: string | null;
  busy: boolean;
  onSelectThread(threadId: string): void;
  onRenameThread(threadId: string, title: string): Promise<void>;
  onArchiveThread(threadId: string): Promise<void>;
  onDeleteThread(threadId: string): Promise<void>;
  onOpenInNewWindow?(threadId: string): void;
  openInNewWindowReason?: string | null;
}

/** A project's Sessions as a lineage tree; a collapsed project renders none. */
function ProjectSessions({
  id,
  expanded,
  threads,
  query,
  selectedThreadId,
  busy,
  onSelectThread,
  onRenameThread,
  onArchiveThread,
  onDeleteThread,
  onOpenInNewWindow,
  openInNewWindowReason,
}: ProjectSessionsProps) {
  if (!expanded) return null;
  return (
    <SessionTree
      id={id}
      threads={threads}
      query={query}
      previewLimit={SESSION_TREE_PREVIEW_LIMIT}
      selectedThreadId={selectedThreadId}
      busy={busy}
      onSelectThread={onSelectThread}
      onRenameThread={onRenameThread}
      onArchiveThread={onArchiveThread}
      onDeleteThread={onDeleteThread}
      onOpenInNewWindow={onOpenInNewWindow}
      openInNewWindowReason={openInNewWindowReason}
    />
  );
}

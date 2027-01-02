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
  SlidersHorizontal,
  Sparkles,
  Store,
  WandSparkles,
  X,
} from "lucide-react";
import type { ComponentType } from "react";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  isRecoveredHistoryProject,
  projectCanExecute,
} from "../../app/projectPresentation";
import type { Project, Thread } from "../../generated/app-server";
import type { DesktopDestination } from "../../app/useDesktopUi";
import {
  MARKETPLACE_SECTIONS,
  type MarketplaceRoute,
  type MarketplaceSection,
} from "../marketplace/routes";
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

interface SidebarDestination {
  id: DesktopDestination;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
}

const DESTINATION_GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  destinations: ReadonlyArray<SidebarDestination>;
}> = [
  {
    id: "work",
    label: "Work",
    destinations: [
      { id: "threads", label: "Sessions", icon: MessageSquare },
      { id: "marketplace", label: "Marketplace", icon: Store },
      { id: "automations", label: "Automations", icon: Sparkles },
      { id: "agents", label: "Agent inbox", icon: Inbox },
      { id: "tasks", label: "Task manager", icon: ClipboardList },
      { id: "issues", label: "Issues", icon: ListChecks },
      { id: "notifications", label: "Notifications", icon: Bell },
    ],
  },
  {
    id: "build",
    label: "Build",
    destinations: [
      { id: "skills", label: "Skills", icon: WandSparkles },
      { id: "plugins", label: "Plugins", icon: SlidersHorizontal },
      { id: "extensions", label: "Extensions", icon: Blocks },
      { id: "mcp", label: "MCP", icon: Cable },
      { id: "lanes", label: "Worktree lanes", icon: GitBranch },
    ],
  },
  {
    id: "knowledge",
    label: "Knowledge",
    destinations: [
      { id: "wiki", label: "Repo wiki", icon: BookOpen },
      { id: "science", label: "Science runs", icon: FlaskConical },
      { id: "evidence", label: "Evidence", icon: FileJson },
    ],
  },
  {
    id: "workspace",
    label: "Workspace",
    destinations: [
      { id: "control-plane", label: "Control plane", icon: ShieldCheck },
      { id: "enterprise", label: "Enterprise", icon: Building2 },
    ],
  },
];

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
  /** The active Marketplace sub-view; sub-items render under the single entry. */
  marketplaceRoute?: MarketplaceRoute;
  settingsOpen: boolean;
  onOpenCommandPalette?(): void;
  onDestination(destination: DesktopDestination): void;
  onMarketplaceSection?(section: MarketplaceSection): void;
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
  marketplaceRoute,
  settingsOpen,
  onOpenCommandPalette,
  onDestination,
  onMarketplaceSection,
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
  const destinationsRef = useRef<HTMLElement | null>(null);
  const [hasMoreDestinations, setHasMoreDestinations] = useState(true);
  const newThreadShortcut = ariaShortcutFor("action.new-thread");
  const paletteShortcut = ariaShortcutFor("nav.command-palette");
  const settingsShortcut = ariaShortcutFor("nav.settings");
  const openProjectShortcut = ariaShortcutFor("action.open-project");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const selectedProject =
    projects.find((project) => project.id === selectedProjectId) ?? null;
  // With no folder open yet, New Session opens the folder picker.
  const canCreateThread = selectedProject === null || projectCanExecute(selectedProject);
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
    // Reveal a deep-linked or final grouped destination without moving focus.
    destinationsRef.current
      ?.querySelector<HTMLElement>(`[data-destination="${destination}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [destination]);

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

      <ScopeSelector
        projects={projects}
        selectedProjectId={selectedProjectId}
        onSelectProject={onSelectProject}
      />

      <div className={styles.destinationScroller}>
        <nav
          ref={destinationsRef}
          className={styles.destinations}
          aria-label={t("sidebar.destinations", "Dirgha destinations")}
          data-at-end={!hasMoreDestinations}
          onScroll={(event) => {
            const target = event.currentTarget;
            const moreButton = target.nextElementSibling;
            if (target.scrollTop + target.clientHeight >= target.scrollHeight - 2 &&
                moreButton?.contains(document.activeElement)) {
              const destinations = target.querySelectorAll<HTMLButtonElement>("button[data-destination]");
              destinations[destinations.length - 1]?.focus({ preventScroll: true });
            }
            setHasMoreDestinations(target.scrollTop + target.clientHeight < target.scrollHeight - 2);
          }}
        >
        {DESTINATION_GROUPS.map((group) => {
          const headingId = `destination-group-${group.id}`;
          return (
            <section className={styles.destinationGroup} key={group.id} aria-labelledby={headingId}>
              <h2 className={styles.destinationHeading} id={headingId}>
                {t(`sidebar.groups.${group.id}`, group.label)}
              </h2>
              {group.destinations.map((entry) => {
                const Icon = entry.icon;
                const isMarketplace = entry.id === "marketplace";
                const activeSection = marketplaceRoute?.section ?? "hub";
                const marketplaceOpen = destination === "marketplace";
                const current = isMarketplace
                  ? marketplaceOpen && activeSection === "hub"
                  : destination === entry.id;
                const button = (
                  <button
                    type="button"
                    key={entry.id}
                    data-active={isMarketplace ? marketplaceOpen : current}
                    data-destination={entry.id}
                    aria-current={current ? "page" : undefined}
                    aria-expanded={isMarketplace ? marketplaceOpen : undefined}
                    aria-controls={isMarketplace ? "marketplace-subnav" : undefined}
                    onClick={() => onDestination(entry.id)}
                  >
                    <Icon size={16} aria-hidden={true} />
                    {entry.id === "control-plane"
                      ? t("sidebar.controlPlane", entry.label)
                      : t(`sidebar.${entry.id}`, entry.label)}
                  </button>
                );
                if (!isMarketplace) return button;
                return (
                  <div key={entry.id} className={styles.marketplaceGroup}>
                    {button}
                    {marketplaceOpen ? (
                      <div
                        id="marketplace-subnav"
                        className={styles.marketplaceSubnav}
                        role="group"
                        aria-label={t("sidebar.marketplaceSections", "Marketplace sections")}
                      >
                        {MARKETPLACE_SECTIONS.filter((section) => section.id !== "hub").map((section) => {
                          const active = activeSection === section.id;
                          return (
                            <button
                              key={section.id}
                              type="button"
                              className={styles.marketplaceSubitem}
                              data-marketplace-section={section.id}
                              data-active={active}
                              aria-current={active ? "page" : undefined}
                              onClick={() => onMarketplaceSection?.(section.id)}
                            >
                              {t(`sidebar.marketplace.${section.id}`, section.label)}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </section>
          );
        })}
        </nav>
        <button
          className={styles.destinationOverflow}
          type="button"
          hidden={!hasMoreDestinations}
          onClick={() => {
            const target = destinationsRef.current;
            target?.scrollBy({ top: Math.max(60, target.clientHeight - 32) });
          }}
        >
          {t("sidebar.moreDestinations", "More destinations")}
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      </div>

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

      {onOpenCommandPalette ? (
        <button
          type="button"
          className={styles.pinnedSettings}
          data-destination="command-palette"
          aria-keyshortcuts={paletteShortcut}
          title={`${modKey()}K`}
          onClick={onOpenCommandPalette}
        >
          <Search size={16} aria-hidden={true} />
          <span className={styles.pinnedLabel}>
            {t("sidebar.commandPalette", "Command palette")}
            <kbd className={styles.shortcutHint}>{modKey()}K</kbd>
          </span>
        </button>
      ) : null}

      <button
        type="button"
        className={styles.pinnedSettings}
        data-active={settingsOpen}
        data-destination="settings"
        aria-current={settingsOpen ? "page" : undefined}
        aria-keyshortcuts={settingsShortcut}
        onClick={onOpenSettings}
      >
        <Settings size={16} aria-hidden={true} />
        {t("sidebar.settings", "Settings")}
      </button>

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

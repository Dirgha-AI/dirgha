/**
 * Settings dialog — the dsh settings-chrome adaptation: a centered modal
 * with a left navigation rail, a content column, and a header carrying the
 * two document-level actions (where writes go, and opening the config file
 * itself). Sections come from `SETTINGS_SECTIONS`; the shell owns zero
 * section copy.
 *
 * D2 adds cross-section search, breadcrumbs and deep links: the search
 * index lives in `settingsSearch.ts`, and landing a result navigates to its
 * section, scrolls/focuses the card anchor when present, and highlights it.
 * `Ctrl/Cmd+,` opens Settings from anywhere (App), and `/` focuses search
 * while this dialog is open unless the user is already typing in a field.
 */

import { ChevronRight, FileText, Search, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  Project,
  SettingsSnapshot,
  SkillInfo,
} from "../../generated/app-server";
import { configScopeLabel } from "../../app/configScope";
import { Dialog } from "../../components/Dialog";
import type { ClientRuntime } from "../../rpc/contracts";
import {
  isEditableTarget,
  isSettingsSearchFocusShortcut,
  isSettingsShortcut,
} from "./settingsKeyboard";
import {
  SETTINGS_DEEP_LINK_PREFIX,
  findSettingsSearchEntryByAnchor,
  parseSettingsDeepLink,
  searchSettings,
  settingsDeepLink,
  type SettingsSearchResult,
} from "./settingsSearch";
import {
  DEFAULT_SETTINGS_SECTION_ID,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  normalizeSettingsSectionId,
  settingsSectionsForGroup,
  type SettingsSectionId,
} from "./settingsSections";
import styles from "./SettingsDialog.module.css";

interface SettingsDialogProps {
  runtime: ClientRuntime;
  project: Project | null;
  settings: SettingsSnapshot | null;
  busy: boolean;
  onRefresh(): Promise<void>;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
  onClose(): void;
  /** Starts a Session that authors a Skill; threaded into Skills. */
  onCreateSkill?(skill: SkillInfo): Promise<void>;
  /**
   * The active Session, when one is open. Session-scoped sections (Git &
   * PRs) read it; the rest ignore it.
   */
  threadId?: string | null;
  initialSection?: SettingsSectionId;
  /** Where focus goes on close when the button that opened it is gone. */
  returnFocus?: RefObject<HTMLElement | null>;
}

export function SettingsDialog({
  runtime,
  project,
  settings,
  busy,
  onRefresh,
  onUpdate,
  onClose,
  onCreateSkill,
  threadId,
  initialSection,
  returnFocus,
}: SettingsDialogProps) {
  const { t } = useTranslation();
  const initialDeepLink =
    initialSection || typeof window === "undefined"
      ? null
      : parseSettingsDeepLink(window.location.hash);
  // Untargeted opens land on General, the conventional entry section;
  // a targeted open (or a legacy section id, or a hash deep link) lands
  // where it was aimed.
  const [activeId, setActiveId] = useState<SettingsSectionId>(() =>
    normalizeSettingsSectionId(initialSection ?? initialDeepLink?.sectionId),
  );
  const [targetAnchor, setTargetAnchor] = useState<string | null>(() =>
    initialSection ? null : (initialDeepLink?.anchor ?? null),
  );
  const [navigationTick, setNavigationTick] = useState(0);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();
  // The dialog can stay mounted while the command palette selects another
  // section over it; follow the new target instead of ignoring it.
  useEffect(() => {
    if (initialSection) setActiveId(normalizeSettingsSectionId(initialSection));
  }, [initialSection]);
  const [scope, setScope] = useState<ConfigScope>("user");
  const [openError, setOpenError] = useState<string | null>(null);
  const canWriteProject = project?.trustState === "trusted";
  const effectiveScope: ConfigScope =
    scope === "project" && canWriteProject ? "project" : "user";
  const active =
    SETTINGS_SECTIONS.find((section) => section.id === activeId) ??
    SETTINGS_SECTIONS.find(
      (section) => section.id === DEFAULT_SETTINGS_SECTION_ID,
    ) ??
    SETTINGS_SECTIONS[0];
  const ActiveSection = active.component;
  const activeGroup =
    SETTINGS_GROUPS.find((group) => group.id === active.group) ??
    SETTINGS_GROUPS[0];
  const targetEntry = useMemo(
    () => findSettingsSearchEntryByAnchor(targetAnchor),
    [targetAnchor],
  );
  const targetTitle = targetEntry
    ? targetEntry.titleKey
      ? t(targetEntry.titleKey, targetEntry.title)
      : targetEntry.title
    : null;
  const results = useMemo(() => searchSettings(query), [query]);
  const flatResults = useMemo(
    () => results.flatMap((group) => group.results),
    [results],
  );
  const resultIndexById = useMemo(
    () =>
      new Map(
        flatResults.map((result, index) => [result.entry.id, index] as const),
      ),
    [flatResults],
  );
  const showResults = query.trim().length > 0;
  const safeActiveIndex =
    flatResults.length === 0
      ? -1
      : Math.min(Math.max(activeIndex, 0), flatResults.length - 1);
  const activeResult =
    safeActiveIndex >= 0 ? flatResults[safeActiveIndex] : null;
  const optionId = (entryId: string) => `${listboxId}-option-${entryId}`;

  const navigateTo = (
    sectionId: SettingsSectionId,
    anchor: string | null = null,
    focus = true,
  ) => {
    setActiveId(sectionId);
    setTargetAnchor(anchor);
    setQuery("");
    setActiveIndex(0);
    if (focus) setNavigationTick((tick) => tick + 1);
  };

  const selectResult = (result: SettingsSearchResult) => {
    navigateTo(result.entry.sectionId, result.entry.anchor ?? null, true);
  };

  useEffect(() => {
    // The server pushes settings.changed when the config file moves under
    // us (another window, an external editor). Refreshing only while the
    // dialog is mounted is the dsh refresh-if-loaded rule: an unopened
    // surface never fetches on background invalidations.
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void runtime
      .onNotification((note) => {
        if (note.method === "settings.changed") void onRefresh();
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribe = dispose;
      });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [runtime, onRefresh]);

  // Keep the URL hash in sync while the dialog is open so the current
  // section/card is a copyable deep link; clear it on close so a later
  // untargeted open still lands on the default section.
  useEffect(() => {
    if (typeof window === "undefined" || !window.history?.replaceState) return;
    const nextHash = settingsDeepLink(activeId, targetAnchor);
    if (window.location.hash === nextHash) return;
    try {
      window.history.replaceState(null, "", nextHash);
    } catch {
      // Deep-link hash sync is best-effort; navigation works without it.
    }
  }, [activeId, targetAnchor]);

  useEffect(() => {
    return () => {
      if (typeof window === "undefined") return;
      if (
        !window.location.hash.startsWith(SETTINGS_DEEP_LINK_PREFIX) ||
        !window.history?.replaceState
      ) {
        return;
      }
      try {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`,
        );
      } catch {
        // Ignore environments that disallow history updates.
      }
    };
  }, []);

  // Scroll/focus/highlight the landed card, or the content top for a
  // section-level result. Highlight stays until the next navigation.
  // A card can mount after this effect runs (some cards load their own
  // state first, like Savvy's CLI preference), so a missing target is
  // watched until it appears instead of being silently dropped.
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    for (const node of root.querySelectorAll<HTMLElement>(
      "[data-settings-highlight]",
    )) {
      node.removeAttribute("data-settings-highlight");
    }
    if (!targetAnchor) {
      if (navigationTick > 0) {
        root.scrollTop = 0;
        root.focus({ preventScroll: true });
      }
      return;
    }
    const reveal = (target: HTMLElement) => {
      target.setAttribute("data-settings-highlight", "true");
      if (navigationTick > 0) {
        if (typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "start", behavior: "smooth" });
        }
        target.focus({ preventScroll: true });
      }
    };
    const target = root.querySelector<HTMLElement>(`#${targetAnchor}`);
    if (target) {
      reveal(target);
      return;
    }
    const observer = new MutationObserver(() => {
      const landed = root.querySelector<HTMLElement>(`#${targetAnchor}`);
      if (!landed) return;
      observer.disconnect();
      reveal(landed);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [activeId, targetAnchor, navigationTick]);

  // `/` focuses search unless the user is already typing in a control;
  // `Ctrl/Cmd+,` re-focuses search when Settings is already open (App owns
  // opening it from a closed state).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isSettingsShortcut(event)) {
        event.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (!isSettingsSearchFocusShortcut(event)) return;
      if (isEditableTarget(event.target)) return;
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      if (!showResults || flatResults.length === 0) return;
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % flatResults.length);
      return;
    }
    if (event.key === "ArrowUp") {
      if (!showResults || flatResults.length === 0) return;
      event.preventDefault();
      setActiveIndex(
        (index) => (index - 1 + flatResults.length) % flatResults.length,
      );
      return;
    }
    if (event.key === "Enter") {
      if (!showResults || !activeResult) return;
      event.preventDefault();
      selectResult(activeResult);
      return;
    }
    if (event.key === "Escape") {
      if (!showResults) return;
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setActiveIndex(0);
    }
  };

  const openConfigFile = async () => {
    if (!settings?.configPath) return;
    setOpenError(null);
    try {
      await runtime.openPath(settings.configPath);
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    // The dialog is the outermost Escape layer: a nested editor that opens
    // later takes the key first, so dismissing it never tears down the
    // dialog around it. Cards hold unsaved drafts (agent models, the
    // default preset), so a stray press on the backdrop does not close it.
    <Dialog
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      labelledBy="settings-dialog-title"
      onClose={onClose}
      returnFocus={returnFocus}
      initialFocus={titleRef}
    >
      <header className={styles.header}>
        <h1 id="settings-dialog-title" ref={titleRef} tabIndex={-1}>{t("settings.title", "Settings")}</h1>
        <div className={styles.headerActions}>
          <label className={styles.scope}>
            {t("settings.writeTo", "Write to")}
            <select
              value={effectiveScope}
              onChange={(event) =>
                setScope(event.target.value as ConfigScope)
              }
            >
              <option value="user">{configScopeLabel("user", t)}</option>
              <option value="project" disabled={!canWriteProject}>
                {configScopeLabel("project", t)}
              </option>
            </select>
          </label>
          <button
            className={styles.documentAction}
            type="button"
            disabled={!settings?.configPath}
            title={settings?.configPath ?? undefined}
            onClick={() => void openConfigFile()}
          >
            <FileText size={14} />
            {runtime.host?.nativeOpen === false ? t("settings.copyConfigPath", "Copy configuration path") : t("settings.openConfig", "Open configuration file")}
          </button>
          <button
            className={styles.close}
            type="button"
            aria-label={t("settings.close", "Close settings")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>
      <div className={styles.searchBar}>
        <div className={styles.searchField}>
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            role="combobox"
            className={styles.searchInput}
            aria-label={t("settings.search.label", "Search settings")}
            aria-expanded={showResults}
            aria-controls={showResults ? listboxId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              showResults && activeResult
                ? optionId(activeResult.entry.id)
                : undefined
            }
            placeholder={t(
              "settings.search.placeholder",
              "Search settings…",
            )}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onSearchKeyDown}
          />
          {query ? (
            <button
              type="button"
              className={styles.searchClear}
              aria-label={t("settings.search.clear", "Clear search")}
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                searchRef.current?.focus();
              }}
            >
              <X size={12} />
            </button>
          ) : null}
          <kbd className={styles.searchHint} aria-hidden="true">
            /
          </kbd>
        </div>
        {showResults ? (
          <div className={styles.searchResults}>
            {flatResults.length === 0 ? (
              <p className={styles.searchEmpty} role="status">
                {t(
                  "settings.search.empty",
                  "No settings match \"{{query}}\".",
                  { query: query.trim() },
                )}
              </p>
            ) : (
              <div
                id={listboxId}
                role="listbox"
                aria-label={t(
                  "settings.search.results",
                  "Settings search results",
                )}
                className={styles.resultsList}
              >
                {results.map((group) => {
                  const groupLabelId = `${listboxId}-group-${group.sectionId}`;
                  return (
                    <div
                      key={group.sectionId}
                      role="group"
                      aria-labelledby={groupLabelId}
                      className={styles.resultGroup}
                    >
                      <p className={styles.resultGroupLabel}>
                        <span id={groupLabelId}>
                          {t(group.sectionLabelKey, group.sectionLabel)}
                        </span>
                        {group.availability === "unavailable" ? (
                          <span className={styles.unavailableTag}>
                            {t(
                              "settings.unavailable.title",
                              "Not available yet",
                            )}
                          </span>
                        ) : null}
                      </p>
                      {group.results.map((result) => {
                        const index =
                          resultIndexById.get(result.entry.id) ?? 0;
                        const selected = index === safeActiveIndex;
                        return (
                          <div
                            key={result.entry.id}
                            id={optionId(result.entry.id)}
                            role="option"
                            aria-selected={selected}
                            className={styles.resultOption}
                            data-active={selected || undefined}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => selectResult(result)}
                          >
                            <span className={styles.resultTitle}>
                              {result.entry.titleKey
                                ? t(
                                    result.entry.titleKey,
                                    result.entry.title,
                                  )
                                : result.entry.title}
                            </span>
                            <span className={styles.resultDescription}>
                              {result.entry.description}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : null}
      </div>
      {openError ? <p className={styles.openError}>{openError}</p> : null}
      <div className={styles.body}>
        <nav
          className={styles.rail}
          aria-label={t("settings.sectionsNav", "Settings sections")}
        >
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.id} className={styles.railGroup}>
              <p className={styles.railGroupLabel}>
                {t(group.labelKey, group.label)}
              </p>
              {settingsSectionsForGroup(group.id).map((section) => {
                const Icon = section.icon;
                const unavailable = section.availability === "unavailable";
                return (
                  <button
                    key={section.id}
                    type="button"
                    className={styles.railButton}
                    data-active={section.id === active.id}
                    onClick={() => navigateTo(section.id, null, false)}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span className={styles.railLabel}>
                      {t(section.labelKey, section.label)}
                      {unavailable ? (
                        // Decorative: the button keeps the plain section
                        // label as its accessible name, and the placeholder
                        // page announces the status once opened.
                        <span
                          className={styles.unavailableTag}
                          data-settings-unavailable-tag=""
                          aria-hidden="true"
                        >
                          {t(
                            "settings.unavailable.title",
                            "Not available yet",
                          )}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div
          className={styles.content}
          ref={contentRef}
          tabIndex={-1}
          data-settings-content=""
        >
          <nav
            className={styles.breadcrumbs}
            aria-label={t("settings.breadcrumbs", "Breadcrumbs")}
          >
            <button
              type="button"
              className={styles.crumbLink}
              onClick={() =>
                navigateTo(DEFAULT_SETTINGS_SECTION_ID, null, true)
              }
            >
              {t("settings.title", "Settings")}
            </button>
            <ChevronRight size={12} aria-hidden="true" />
            <span className={styles.crumb}>
              {t(activeGroup.labelKey, activeGroup.label)}
            </span>
            <ChevronRight size={12} aria-hidden="true" />
            <button
              type="button"
              className={styles.crumbLink}
              aria-current={targetTitle ? undefined : "page"}
              onClick={() => navigateTo(active.id, null, true)}
            >
              {t(active.labelKey, active.label)}
            </button>
            {targetTitle ? (
              <>
                <ChevronRight size={12} aria-hidden="true" />
                <span className={styles.crumb} aria-current="page">
                  {targetTitle}
                </span>
              </>
            ) : null}
          </nav>
          <ActiveSection
            runtime={runtime}
            project={project}
            settings={settings}
            busy={busy}
            scope={effectiveScope}
            onCreateSkill={onCreateSkill}
            threadId={threadId ?? null}
            onRefresh={onRefresh}
            onUpdate={onUpdate}
          />
        </div>
      </div>
    </Dialog>
  );
}

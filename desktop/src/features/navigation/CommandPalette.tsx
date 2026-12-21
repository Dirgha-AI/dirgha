/**
 * Desktop command palette (⌘K / Ctrl+K).
 *
 * Uses cmdk (MIT) for fuzzy filtering + keyboard listbox behaviour and the
 * app's existing Dialog primitive for focus trap, Escape-stack handling and
 * focus restoration. Commands come from the central registry in `commands.ts`;
 * this component only renders groups, keybinding hints and recent items.
 */
import { Command, defaultFilter, useCommandState } from "cmdk";
import { Search } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../components/Dialog";
import { parseChord } from "../../app/settings/chords";
import { effectiveChord } from "../../app/settings/keybindings";
import type { DesktopDestination } from "../../app/useDesktopUi";
import type { Thread } from "../../generated/app-server";
import { isMacPlatform } from "../../platform/modKey";
import {
  readRecentCommandIds,
  rememberRecentCommand,
  resolveCommands,
  type CommandContext,
  type CommandGroup,
  type ResolvedCommand,
} from "./commands";
import type {
  PaletteFileResult,
  PaletteSearchProvider,
  PaletteSessionResult,
} from "./paletteProviders";
import { useDebouncedValue } from "./useDebouncedValue";
import styles from "./CommandPalette.module.css";

interface DestinationEntry {
  id: DesktopDestination;
  labelKey: string;
  label: string;
  hint: string;
}

const DESTINATIONS: readonly DestinationEntry[] = [
  { id: "threads", labelKey: "sidebar.threads", label: "Threads", hint: "Sessions" },
  { id: "automations", labelKey: "sidebar.automations", label: "Automations", hint: "Routines" },
  { id: "skills", labelKey: "sidebar.skills", label: "Skills", hint: "Reusable capabilities" },
  { id: "plugins", labelKey: "sidebar.plugins", label: "Plugins", hint: "Extensions" },
  { id: "mcp", labelKey: "sidebar.mcp", label: "MCP", hint: "Servers & tools" },
  { id: "agents", labelKey: "sidebar.agents", label: "Agents", hint: "Avatars & teams" },
  { id: "tasks", labelKey: "sidebar.tasks", label: "Task manager", hint: "Agents across roots" },
  { id: "science", labelKey: "sidebar.science", label: "Science", hint: "Workbench" },
  { id: "control-plane", labelKey: "sidebar.controlPlane", label: "Control Plane", hint: "Workspace API" },
  { id: "evidence", labelKey: "sidebar.evidence", label: "Evidence", hint: "Receipts & bundles" },
  { id: "issues", labelKey: "sidebar.issues", label: "Issues", hint: "Workspace findings" },
];

export function isCommandPaletteShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">,
): boolean {
  return (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "k"
  );
}

const GROUP_HINTS: Record<CommandGroup, string> = {
  actions: "Action",
  navigate: "Go",
  settings: "Settings",
  appearance: "Appearance",
  view: "View",
};

const GROUP_HEADINGS: Record<CommandGroup, { key: string; label: string }> = {
  actions: { key: "commandPalette.group.actions", label: "Actions" },
  navigate: { key: "commandPalette.group.navigate", label: "Navigate" },
  settings: { key: "commandPalette.group.settings", label: "Settings" },
  appearance: { key: "commandPalette.group.appearance", label: "Appearance" },
  view: { key: "commandPalette.group.view", label: "View" },
};

const GROUP_ORDER: readonly CommandGroup[] = [
  "actions",
  "navigate",
  "settings",
  "appearance",
  "view",
];

/**
 * Translate a command's bound chord into ARIA `aria-keyshortcuts` syntax
 * (`Control+N`; `Meta+N` on macOS), mirroring DesktopSidebar's conversion.
 * Returns undefined when the command has no valid binding, so an attribute is
 * never invented for an unbound row.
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

/**
 * cmdk 1.1.1 updates its internal `value` (and item `aria-selected`) during
 * its scheduler pass, but its `selectedItemId` sync can run before the new
 * option has rendered (or keep a stale id). That leaves `aria-activedescendant`
 * unset/stale on open and after filtering even though an option is selected.
 * Reconcile both attributes from cmdk's committed `value` on every render;
 * keyboard handling still uses cmdk's own DOM lookups and state. Render this
 * after `Command.List` so its recreated ref is attached before this layout
 * effect runs.
 */
function ActiveDescendantSync({
  inputRef,
  listRef,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
}) {
  const cmdkValue = useCommandState((state) => state.value);
  const cmdkSelectedItemId = useCommandState((state) => state.selectedItemId);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const items = Array.from(
      list.querySelectorAll<HTMLElement>('[cmdk-item=""]'),
    );
    const active =
      (cmdkValue
        ? items.find((item) => item.getAttribute("data-value") === cmdkValue)
        : undefined) ??
      (cmdkSelectedItemId
        ? items.find(
            (item) =>
              item.id === cmdkSelectedItemId &&
              item.getAttribute("aria-selected") === "true",
          )
        : undefined);
    const activeId = active?.id ?? null;
    for (const element of [inputRef.current, list]) {
      if (!element) continue;
      if (activeId) element.setAttribute("aria-activedescendant", activeId);
      else element.removeAttribute("aria-activedescendant");
    }
  });

  return null;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose(): void;
  context: CommandContext;
  /** Recently active Sessions shown in the Recent group when search is empty. */
  recentThreads?: readonly Thread[];
  onSelectThread?(threadId: string): void;
  /** Ranked workspace file search; selecting a result opens it in the workbench. */
  fileProvider?: PaletteSearchProvider<PaletteFileResult>;
  onSelectFile?(path: string): void;
  /** Ranked Session search across titles, ids and workspace paths. */
  sessionProvider?: PaletteSearchProvider<PaletteSessionResult>;
}

export function CommandPalette({
  open,
  onClose,
  context,
  recentThreads = [],
  onSelectThread,
  fileProvider,
  onSelectFile,
  sessionProvider,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [recentIds, setRecentIds] = useState<string[]>(() =>
    readRecentCommandIds(),
  );
  const [fileResults, setFileResults] = useState<PaletteFileResult[]>([]);
  const [sessionResults, setSessionResults] = useState<PaletteSessionResult[]>(
    [],
  );
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [selectedValue, setSelectedValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const debouncedQuery = useDebouncedValue(query, 120);
  const commands = useMemo(() => resolveCommands(context), [context]);
  const byId = useMemo(
    () => new Map(commands.map((command) => [command.id, command])),
    [commands],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setRecentIds(readRecentCommandIds());
    setFileResults([]);
    setSessionResults([]);
    setFileLoading(false);
    setFileError(null);
    // Leave `selectedValue` empty so cmdk's own registration pass selects the
    // first available (non-disabled) option on open. Writing `""` here after
    // cmdk has auto-selected would clear `aria-selected` and
    // `aria-activedescendant` until the first arrow key.
  }, [open]);

  // Once ranked provider results land, select the top result so Enter opens it
  // and arrows walk the list. Query changes are otherwise handled by cmdk,
  // which selects the first available match when the search changes.
  useEffect(() => {
    if (!open || query.trim() === "") {
      if (!open) setSelectedValue("");
      return;
    }
    if (fileResults.length > 0) {
      setSelectedValue(`palette-file:${fileResults[0].path}`);
      return;
    }
    if (sessionResults.length > 0) {
      setSelectedValue(`palette-session:${sessionResults[0].thread.id}`);
    }
  }, [fileResults, open, query, sessionResults]);

  useEffect(() => {
    if (!open) return;
    const trimmed = debouncedQuery.trim();
    if (!trimmed) {
      setFileResults([]);
      setSessionResults([]);
      setFileLoading(false);
      setFileError(null);
      return;
    }
    let cancelled = false;
    setFileError(null);
    setFileLoading(Boolean(fileProvider));
    // Invoke inside a microtask so a provider that throws synchronously is
    // handled by the same rejection path as an async failure.
    const runProvider = <Result,>(
      provider: PaletteSearchProvider<Result> | undefined,
    ): Promise<Result[]> =>
      provider
        ? Promise.resolve().then(() => provider.search(trimmed))
        : Promise.resolve([]);
    const fileTask = runProvider(fileProvider);
    const sessionTask = runProvider(sessionProvider);
    sessionTask
      .then((results) => {
        if (!cancelled) setSessionResults(results);
      })
      .catch(() => {
        if (!cancelled) setSessionResults([]);
      });
    fileTask
      .then((results) => {
        if (cancelled) return;
        setFileResults(results);
        setFileLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setFileResults([]);
        setFileLoading(false);
        setFileError(
          t("commandPalette.fileUnavailable", "File index is unavailable."),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [open, debouncedQuery, fileProvider, sessionProvider, t]);

  // Provider rows are already filtered and ranked; keep their order stable
  // while cmdk still fuzzy-filters the command registry as before.
  const providerReady = debouncedQuery.trim() === query.trim();

  const paletteFilter = useCallback(
    (value: string, search: string, keywords?: string[]) => {
      if (value.startsWith("palette-file:")) return 0.99;
      if (value.startsWith("palette-session:")) return 0.98;
      return defaultFilter(value, search, keywords);
    },
    [],
  );

  if (!open) return null;

  const labelFor = (command: ResolvedCommand) =>
    command.titleKey ? t(command.titleKey, command.title) : command.title;

  const valueFor = (command: ResolvedCommand) =>
    `${labelFor(command)} ${command.keywords.join(" ")} ${command.group}`;

  const runCommand = (command: ResolvedCommand) => {
    if (!command.available) return;
    setRecentIds(rememberRecentCommand(command.id, recentIds));
    void command.run();
    onClose();
  };

  const recentCommands = recentIds
    .map((id) => byId.get(id))
    .filter((command): command is ResolvedCommand => Boolean(command));
  const showRecent =
    query.trim() === "" &&
    (recentCommands.length > 0 ||
      (recentThreads.length > 0 && Boolean(onSelectThread)));

  const renderCommand = (command: ResolvedCommand, keyPrefix: string) => {
    const label = labelFor(command);
    return (
      <Command.Item
        key={`${keyPrefix}-${command.id}`}
        value={valueFor(command)}
        disabled={!command.available}
        aria-keyshortcuts={
          command.available ? ariaShortcutFor(command.id) : undefined
        }
        className={styles.item}
        onSelect={() => runCommand(command)}
      >
        <span className={styles.itemTitle}>{label}</span>
        {!command.available ? (
          <span className={styles.reason}>{command.disabledReason}</span>
        ) : command.keybinding ? (
          <kbd className={styles.kbd}>{command.keybinding}</kbd>
        ) : (
          <span className={styles.hint}>{GROUP_HINTS[command.group]}</span>
        )}
      </Command.Item>
    );
  };

  return (
    <Dialog
      label={t("commandPalette.label", "Command palette")}
      className={styles.palette}
      backdropClassName={styles.backdrop}
      closeOnBackdrop
      onClose={onClose}
    >
      <Command
        className={styles.command}
        label={t("commandPalette.label", "Command palette")}
        filter={paletteFilter}
        value={selectedValue}
        onValueChange={setSelectedValue}
      >
        <div className={styles.searchRow}>
          <Search size={16} aria-hidden="true" />
          <Command.Input
            ref={inputRef}
            autoFocus
            value={query}
            onValueChange={setQuery}
            className={styles.input}
            placeholder={t(
              "commandPalette.placeholder",
              "Search actions, files, Sessions and settings…",
            )}
            aria-label={t("commandPalette.search", "Search commands")}
          />
        </div>
        <Command.List ref={listRef} className={styles.list}>
          <Command.Empty className={styles.empty}>
            <strong>{t("commandPalette.empty", "No matching commands.")}</strong>
            <small>
              {t(
                "commandPalette.emptyHint",
                "Try “new thread”, a destination, or a setting.",
              )}
            </small>
          </Command.Empty>

          {query.trim() !== "" && providerReady && fileProvider ? (
            <Command.Group
              heading={t("commandPalette.group.files", "Files")}
              className={styles.group}
              forceMount
            >
              {fileLoading ? (
                <p className={styles.providerStatus} role="status">
                  {t("commandPalette.filesLoading", "Searching files…")}
                </p>
              ) : null}
              {fileError ? (
                <p className={styles.providerStatus} role="status">
                  {fileError}
                </p>
              ) : null}
              {fileResults.map((result) => (
                <Command.Item
                  key={`file-${result.path}`}
                  value={`palette-file:${result.path}`}
                  forceMount
                  className={styles.item}
                  data-provider="file"
                  onSelect={() => {
                    onSelectFile?.(result.path);
                    onClose();
                  }}
                >
                  <span className={styles.itemTitle}>{result.path}</span>
                  <span className={styles.hint}>
                    {t("commandPalette.fileHint", "File")}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}

          {query.trim() !== "" && providerReady && sessionProvider ? (
            <Command.Group
              heading={t("commandPalette.group.sessions", "Sessions")}
              className={styles.group}
              forceMount
            >
              {sessionResults.map(({ thread }) => (
                <Command.Item
                  key={`session-${thread.id}`}
                  value={`palette-session:${thread.id}`}
                  forceMount
                  className={styles.item}
                  data-provider="session"
                  onSelect={() => {
                    onSelectThread?.(thread.id);
                    onClose();
                  }}
                >
                  <span className={styles.itemTitle}>{thread.title}</span>
                  <span className={styles.hint}>
                    {t("commandPalette.sessionHint", "Session")}
                  </span>
                </Command.Item>
              ))}
            </Command.Group>
          ) : null}

          {showRecent ? (
            <Command.Group
              heading={t("commandPalette.group.recent", "Recent")}
              className={styles.group}
            >
              {recentCommands.map((command) =>
                renderCommand(command, "recent"),
              )}
              {onSelectThread
                ? recentThreads.map((thread) => (
                    <Command.Item
                      key={`recent-thread-${thread.id}`}
                      value={`${thread.title} ${thread.workspacePath} session recent`}
                      className={styles.item}
                      onSelect={() => {
                        onSelectThread(thread.id);
                        onClose();
                      }}
                    >
                      <span className={styles.itemTitle}>{thread.title}</span>
                      <span className={styles.hint}>
                        {t("commandPalette.sessionHint", "Session")}
                      </span>
                    </Command.Item>
                  ))
                : null}
            </Command.Group>
          ) : null}

          {GROUP_ORDER.map((group) => {
            const items = commands.filter((command) => command.group === group);
            if (items.length === 0) return null;
            const heading = GROUP_HEADINGS[group];
            return (
              <Command.Group
                key={group}
                heading={t(heading.key, heading.label)}
                className={styles.group}
              >
                {items.map((command) => renderCommand(command, group))}
              </Command.Group>
            );
          })}
        </Command.List>
        <ActiveDescendantSync inputRef={inputRef} listRef={listRef} />
        <div className={styles.footer}>
          <span>↑↓ navigate</span>
          <span>↵ select</span>
          <span>esc close</span>
        </div>
      </Command>
    </Dialog>
  );
}

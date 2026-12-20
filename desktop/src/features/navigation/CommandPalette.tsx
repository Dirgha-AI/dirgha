/**
 * Desktop command palette (⌘K / Ctrl+K).
 *
 * Uses cmdk (MIT) for fuzzy filtering + keyboard listbox behaviour and the
 * app's existing Dialog primitive for focus trap, Escape-stack handling and
 * focus restoration. Commands come from the central registry in `commands.ts`;
 * this component only renders groups, keybinding hints and recent items.
 */
import { Command } from "cmdk";
import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../components/Dialog";
import type { Thread } from "../../generated/app-server";
import {
  readRecentCommandIds,
  rememberRecentCommand,
  resolveCommands,
  type CommandContext,
  type CommandGroup,
  type ResolvedCommand,
} from "./commands";
import styles from "./CommandPalette.module.css";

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

export interface CommandPaletteProps {
  open: boolean;
  onClose(): void;
  context: CommandContext;
  /** Recently active Sessions shown in the Recent group when search is empty. */
  recentThreads?: readonly Thread[];
  onSelectThread?(threadId: string): void;
}

export function CommandPalette({
  open,
  onClose,
  context,
  recentThreads = [],
  onSelectThread,
}: CommandPaletteProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [recentIds, setRecentIds] = useState<string[]>(() =>
    readRecentCommandIds(),
  );
  const commands = useMemo(() => resolveCommands(context), [context]);
  const byId = useMemo(
    () => new Map(commands.map((command) => [command.id, command])),
    [commands],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setRecentIds(readRecentCommandIds());
  }, [open]);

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
      <Command className={styles.command} label={t("commandPalette.label", "Command palette")}>
        <div className={styles.searchRow}>
          <Search size={16} aria-hidden="true" />
          <Command.Input
            autoFocus
            value={query}
            onValueChange={setQuery}
            className={styles.input}
            placeholder={t(
              "commandPalette.placeholder",
              "Search actions, destinations and settings…",
            )}
            aria-label={t("commandPalette.search", "Search commands")}
          />
        </div>
        <Command.List className={styles.list}>
          <Command.Empty className={styles.empty}>
            <strong>{t("commandPalette.empty", "No matching commands.")}</strong>
            <small>
              {t(
                "commandPalette.emptyHint",
                "Try “new thread”, a destination, or a setting.",
              )}
            </small>
          </Command.Empty>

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
        <div className={styles.footer}>
          <span>↑↓ navigate</span>
          <span>↵ select</span>
          <span>esc close</span>
        </div>
      </Command>
    </Dialog>
  );
}

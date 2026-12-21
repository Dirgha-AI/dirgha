/**
 * Keyboard shortcuts — the read-only cheat sheet.
 *
 * One list, built from the keybinding catalogue rather than from a copy of it:
 * `resolvedKeybindings()` is the same call the dispatcher and the Settings
 * editor read, so a row here is a chord the shell really receives, and a user
 * override shows up as soon as it is written. Nothing in this file names a
 * chord; the only keys rendered are the ones the registry resolves.
 *
 * It is a modal through the shared `Dialog` primitive, so Escape closes it,
 * Tab stays inside it and focus returns to whatever opened it. It opens from
 * the `nav.keyboard-shortcuts` command (palette row and configurable chord).
 */
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { displayChord } from "../../app/settings/chords";
import {
  resolvedKeybindings,
  type KeybindingGroup,
  type ResolvedKeybinding,
} from "../../app/settings/keybindings";
import { subscribeToDesktopSettings } from "../../app/settings/store";
import { Dialog } from "../../components/Dialog";
import styles from "./KeyboardShortcutsDialog.module.css";

const GROUP_ORDER: readonly KeybindingGroup[] = [
  "navigation",
  "sessions",
  "view",
];

const GROUP_LABELS: Record<KeybindingGroup, string> = {
  navigation: "Navigation",
  sessions: "Sessions",
  view: "View",
};

export interface KeyboardShortcutsDialogProps {
  onClose(): void;
}

export function KeyboardShortcutsDialog({
  onClose,
}: KeyboardShortcutsDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const introId = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // Read on mount and re-read on every settings write, so a remap made while
  // the sheet is open is reflected without closing and reopening it.
  const [rows, setRows] = useState<ResolvedKeybinding[]>(() =>
    resolvedKeybindings(),
  );
  useEffect(
    () => subscribeToDesktopSettings(() => setRows(resolvedKeybindings())),
    [],
  );

  return (
    <Dialog
      className={styles.dialog}
      backdropClassName={styles.backdrop}
      closeOnBackdrop
      labelledBy={titleId}
      aria-describedby={introId}
      initialFocus={closeRef}
      onClose={onClose}
    >
      <header className={styles.header}>
        <h2 id={titleId}>{t("shortcuts.title", "Keyboard shortcuts")}</h2>
        <button
          ref={closeRef}
          type="button"
          className={styles.close}
          onClick={onClose}
          aria-label={t("shortcuts.close", "Close keyboard shortcuts")}
        >
          ×
        </button>
      </header>
      <p id={introId} className={styles.intro}>
        {t(
          "shortcuts.intro",
          "Every global shortcut in this window. Remap one in Settings → Keyboard shortcuts.",
        )}
      </p>
      <div className={styles.groups}>
        {GROUP_ORDER.map((group) => {
          const groupRows = rows.filter((row) => row.command.group === group);
          if (groupRows.length === 0) return null;
          const headingId = `${titleId}-${group}`;
          return (
            <section
              key={group}
              className={styles.group}
              aria-labelledby={headingId}
            >
              <h3 id={headingId} className={styles.groupLabel}>
                {t(
                  `settings.keybindings.group.${group}`,
                  GROUP_LABELS[group],
                )}
              </h3>
              <ul className={styles.list}>
                {groupRows.map((row) => (
                  <li
                    key={row.command.id}
                    className={styles.row}
                    data-command-id={row.command.id}
                  >
                    <span className={styles.commandTitle}>
                      {row.command.title}
                    </span>
                    <kbd className={styles.kbd}>{displayChord(row.chord)}</kbd>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </Dialog>
  );
}

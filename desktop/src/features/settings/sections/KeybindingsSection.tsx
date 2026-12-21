/**
 * Keyboard shortcuts — the remap editor.
 *
 * Three columns of truth, in order: the command (searchable), the chord
 * currently in force, and the controls that change it. The chord is never
 * edited as text: pressing "Change" captures the next keydown, so what is
 * stored is a chord the browser actually delivered rather than a string the
 * user mistyped.
 *
 * Every decision is delegated:
 *  - the command list and defaults come from `settings/keybindings.ts`;
 *  - capture, canonicalisation and the reserved-OS list come from
 *    `settings/chords.ts`;
 *  - validation (including duplicate detection) is done before any write, and
 *    the same rule is re-applied on the next read;
 *  - persistence is the desktop settings schema, so a remap migrates and
 *    survives restarts like every other preference.
 *
 * A conflict is shown and *not stored*: the existing owner keeps its chord and
 * the capture stays open so the user can press another combination. Escape
 * cancels without writing.
 */

import { useEffect, useMemo, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { RotateCcw, Search } from "lucide-react";

import { NARROW_LAYOUT } from "../../../app/layout";
import { useMediaQuery } from "../../../app/useMediaQuery";
import {
  chordFromEvent,
  displayChord,
} from "../../../app/settings/chords";
import {
  KEYBINDING_COMMANDS,
  captureKeybinding,
  keybindingCommand,
  overriddenCount,
  resetAllKeybindings,
  resetKeybinding,
  resolvedKeybindings,
  setKeybinding,
  validateKeybinding,
  type KeybindingGroup,
  type ResolvedKeybinding,
} from "../../../app/settings/keybindings";
import styles from "./KeybindingsSection.module.css";

const GROUP_LABELS: Record<KeybindingGroup, string> = {
  navigation: "Navigation",
  sessions: "Sessions",
  view: "View",
};

const GROUP_ORDER: readonly KeybindingGroup[] = [
  "navigation",
  "sessions",
  "view",
];

interface Notice {
  kind: "conflict" | "reserved" | "invalid" | "saved";
  text: string;
}

function matchesQuery(row: ResolvedKeybinding, query: string): boolean {
  if (query.trim() === "") return true;
  const needle = query.trim().toLowerCase();
  const { command } = row;
  return [
    command.title,
    command.description,
    command.group,
    displayChord(row.chord),
    ...command.keywords,
  ]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

export function KeybindingsSection() {
  const { t } = useTranslation();
  const compact = useMediaQuery(NARROW_LAYOUT);
  const [revision, bump] = useReducer((value: number) => value + 1, 0);
  const [query, setQuery] = useState("");
  const [capturing, setCapturing] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const bindings = useMemo(() => resolvedKeybindings(), [revision]);
  const changedCount = useMemo(() => overriddenCount(), [revision]);
  const visible = bindings.filter((row) => matchesQuery(row, query));

  useEffect(() => {
    if (!capturing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // The capture owns the keyboard: no palette, no sidebar, no dialog.
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setCapturing(null);
        setNotice(null);
        return;
      }
      // A bare modifier is not a chord yet; wait for a real key.
      if (chordFromEvent(event) === null) return;
      const result = captureKeybinding(capturing, event);
      if (result.ok) {
        setKeybinding(capturing, result.chord);
        setCapturing(null);
        setNotice({
          kind: "saved",
          text: t(
            "settings.keybindings.saved",
            "{{chord}} now runs {{command}}.",
            {
              chord: displayChord(result.chord),
              command: keybindingCommand(capturing)?.title ?? capturing,
            },
          ),
        });
        bump();
        return;
      }
      setNotice({
        kind:
          result.reason === "conflict"
            ? "conflict"
            : result.reason === "reserved"
              ? "reserved"
              : "invalid",
        text: result.message,
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [capturing, t]);

  const resetOne = (commandId: string) => {
    resetKeybinding(commandId);
    setCapturing(null);
    setNotice(null);
    bump();
  };

  const resetAll = () => {
    resetAllKeybindings();
    setCapturing(null);
    setNotice(null);
    bump();
  };

  const startCapture = (commandId: string) => {
    setCapturing(commandId);
    setNotice(null);
    // An existing conflict cannot normally exist (writes refuse duplicates),
    // but a hand-edited envelope could carry one; surface it on inspection.
    const current = bindings.find((row) => row.command.id === commandId);
    if (current) {
      const check = validateKeybinding(commandId, current.chord);
      if (!check.ok && check.reason === "conflict") {
        setNotice({ kind: "conflict", text: check.message });
      }
    }
  };

  return (
    <section
      className={styles.card}
      data-compact={compact || undefined}
      aria-labelledby="keybindings-title"
    >
      <header className={styles.header}>
        <div>
          <h2 id="keybindings-title">
            {t("settings.keybindings.title", "Keyboard shortcuts")}
          </h2>
          <p className={styles.intro}>
            {t(
              "settings.keybindings.intro",
              "Shortcuts apply to this window as soon as they are changed. " +
                "A combination already in use, or one the operating system " +
                "owns, is refused rather than stored.",
            )}
          </p>
        </div>
        <button
          type="button"
          className={styles.resetAll}
          onClick={resetAll}
          disabled={changedCount === 0}
        >
          <RotateCcw size={14} aria-hidden="true" />
          {t("settings.keybindings.resetAll", "Reset all")}
        </button>
      </header>

      <label className={styles.search}>
        <Search size={14} aria-hidden="true" />
        <span className={styles.searchLabel}>
          {t("settings.keybindings.search", "Search commands")}
        </span>
        <input
          type="search"
          value={query}
          placeholder={t(
            "settings.keybindings.searchPlaceholder",
            "Command, action or chord",
          )}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {notice ? (
        <p
          className={styles.notice}
          data-kind={notice.kind}
          role={notice.kind === "saved" ? "status" : "alert"}
        >
          {notice.text}
        </p>
      ) : null}

      {visible.length === 0 ? (
        <p className={styles.empty}>
          {t(
            "settings.keybindings.empty",
            "No command matches “{{query}}”.",
            { query },
          )}
        </p>
      ) : (
        GROUP_ORDER.map((group) => {
          const rows = visible.filter((row) => row.command.group === group);
          if (rows.length === 0) return null;
          return (
            <div key={group} className={styles.group}>
              <h3 className={styles.groupLabel}>
                {t(
                  `settings.keybindings.group.${group}`,
                  GROUP_LABELS[group],
                )}
              </h3>
              <ul className={styles.rows}>
                {rows.map((row) => {
                  const { command } = row;
                  const isCapturing = capturing === command.id;
                  return (
                    <li
                      key={command.id}
                      className={styles.row}
                      data-command-id={command.id}
                      data-capturing={isCapturing || undefined}
                    >
                      <div className={styles.command}>
                        <span className={styles.commandTitle}>
                          {command.title}
                        </span>
                        <span className={styles.commandDescription}>
                          {command.description}
                        </span>
                      </div>
                      <div className={styles.binding}>
                        {isCapturing ? (
                          <span className={styles.captureHint}>
                            {t(
                              "settings.keybindings.press",
                              "Press a combination… Esc cancels",
                            )}
                          </span>
                        ) : (
                          <kbd className={styles.kbd}>
                            {displayChord(row.chord)}
                          </kbd>
                        )}
                        {!row.isDefault && !isCapturing ? (
                          <span className={styles.defaultHint}>
                            {t(
                              "settings.keybindings.defaultWas",
                              "Default {{chord}}",
                              {
                                chord: displayChord(
                                  keybindingCommand(command.id)?.defaultChord ??
                                    row.chord,
                                ),
                              },
                            )}
                          </span>
                        ) : null}
                      </div>
                      <div className={styles.controls}>
                        <button
                          type="button"
                          onClick={() =>
                            isCapturing
                              ? setCapturing(null)
                              : startCapture(command.id)
                          }
                          aria-label={
                            isCapturing
                              ? t(
                                  "settings.keybindings.cancelFor",
                                  "Cancel changing {{command}}",
                                  { command: command.title },
                                )
                              : t(
                                  "settings.keybindings.changeFor",
                                  "Change shortcut for {{command}}",
                                  { command: command.title },
                                )
                          }
                        >
                          {isCapturing
                            ? t("settings.keybindings.cancel", "Cancel")
                            : t("settings.keybindings.change", "Change")}
                        </button>
                        {!row.isDefault ? (
                          <button
                            type="button"
                            className={styles.reset}
                            onClick={() => resetOne(command.id)}
                            aria-label={t(
                              "settings.keybindings.resetFor",
                              "Reset {{command}} to its default shortcut",
                              { command: command.title },
                            )}
                          >
                            {t("settings.keybindings.reset", "Reset")}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })
      )}

      <p className={styles.footnote}>
        {t(
          "settings.keybindings.footnote",
          "Defaults cover the shortcuts the shell already receives: " +
            "{{count}} commands. Editing a shortcut is saved on this machine only.",
          { count: KEYBINDING_COMMANDS.length },
        )}
      </p>
    </section>
  );
}

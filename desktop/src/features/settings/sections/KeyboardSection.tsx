/**
 * Settings → Keyboard — keybinding editor.
 *
 * Lists every desktop action from the keybinding registry with its current
 * chord, captures a replacement chord, detects collisions against other
 * actions (offering replace or cancel), resets one or all actions, and
 * persists the override map to user config through the existing
 * `settings/update` RPC (never localStorage). Labels follow the platform
 * through `platform/modKey`.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Dialog } from "../../../components/Dialog";
import {
  KEYBINDING_ACTIONS,
  chordFromEvent,
  findConflict,
  formatChord,
  readKeybindingOverrides,
  replaceConflict,
  resolveKeybindings,
  withKeybinding,
  type KeybindingAction,
  type KeybindingOverrides,
} from "../../keybindings/keybindings";
import type { SettingsSectionProps } from "../settingsSections";
import styles from "./KeyboardSection.module.css";
import managementStyles from "../../management/ManagementWorkspace.module.css";

interface PendingConflict {
  actionId: string;
  chord: string;
  existing: KeybindingAction;
}

export function KeyboardSection({
  settings,
  busy,
  onUpdate,
}: SettingsSectionProps) {
  const { t } = useTranslation();
  const overrides = readKeybindingOverrides(settings?.keybindings);
  const bindings = resolveKeybindings(overrides);
  const [capturingId, setCapturingId] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (next: KeybindingOverrides) => {
    setSaving(true);
    setError(null);
    try {
      const saved = await onUpdate({ keybindings: next }, "user");
      if (!saved) {
        setError(
          t(
            "settings.keybindings.saveFailed",
            "Could not save the shortcut. Check the configuration and try again.",
          ),
        );
      }
      return saved;
    } catch {
      setError(
        t(
          "settings.keybindings.saveFailed",
          "Could not save the shortcut. Check the configuration and try again.",
        ),
      );
      return false;
    } finally {
      setSaving(false);
    }
  };

  const applyChord = async (actionId: string, chord: string) => {
    const existing = findConflict(actionId, chord, bindings);
    setCapturingId(null);
    if (existing) {
      setConflict({ actionId, chord, existing });
      return;
    }
    await save(withKeybinding(overrides, actionId, chord));
  };

  useEffect(() => {
    if (!capturingId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setCapturingId(null);
        return;
      }
      // Capture-phase: keep the chord away from the dialog's Escape layer and
      // the shell's global shortcuts while the recorder is listening.
      event.preventDefault();
      event.stopImmediatePropagation();
      const chord = chordFromEvent(event);
      if (!chord) return; // modifier-only or unsupported key: keep waiting
      void applyChord(capturingId, chord);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  });

  const replace = async () => {
    if (!conflict) return;
    const { actionId, chord, existing } = conflict;
    setConflict(null);
    await save(replaceConflict(overrides, actionId, chord, existing.id));
  };

  const hasOverrides = KEYBINDING_ACTIONS.some(
    (action) => bindings[action.id] !== action.defaultChord,
  );
  const disabled = busy || saving;

  return (
    <section className={managementStyles.section} aria-labelledby="keyboard-settings-title">
      <header className={managementStyles.sectionHeader}>
        <div>
          <h2 id="keyboard-settings-title">
            {t("settings.keyboard.title", "Keyboard")}
          </h2>
          <p>
            {t(
              "settings.keyboard.description",
              "Change desktop shortcuts, replace conflicting bindings, or restore the defaults. Shortcuts are saved in your user configuration.",
            )}
          </p>
        </div>
        <button
          type="button"
          className={managementStyles.secondaryButton}
          disabled={disabled || !hasOverrides}
          onClick={() => void save({})}
        >
          {t("settings.keyboard.resetAll", "Reset all")}
        </button>
      </header>

      <p className={managementStyles.note}>
        {t(
          "settings.keyboard.scopeNote",
          "Keybindings are user-scoped and apply in every workspace. Changes take effect immediately after saving.",
        )}
      </p>

      <table className={styles.table} aria-label={t("settings.keyboard.table", "Keyboard shortcuts")}>
        <thead>
          <tr>
            <th scope="col">{t("settings.keyboard.action", "Action")}</th>
            <th scope="col">{t("settings.keyboard.shortcut", "Shortcut")}</th>
            <th scope="col">
              <span className={styles.srOnly}>
                {t("settings.keyboard.controls", "Controls")}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {KEYBINDING_ACTIONS.map((action) => {
            const title = t(action.titleKey, action.title);
            const chord = bindings[action.id];
            const capturing = capturingId === action.id;
            const isDefault = chord === action.defaultChord;
            return (
              <tr key={action.id} data-action={action.id}>
                <th scope="row">
                  <span className={styles.actionTitle}>{title}</span>
                  <small className={styles.actionDescription}>
                    {t(action.descriptionKey, action.description)}
                  </small>
                </th>
                <td>
                  {capturing ? (
                    <span className={styles.capturing} aria-live="polite">
                      {t(
                        "settings.keyboard.pressShortcut",
                        "Press a shortcut… (Esc to cancel)",
                      )}
                    </span>
                  ) : (
                    <kbd className={styles.chord}>
                      {chord
                        ? formatChord(chord)
                        : t("settings.keyboard.unbound", "Unbound")}
                    </kbd>
                  )}
                </td>
                <td className={styles.rowActions}>
                  <button
                    type="button"
                    className={managementStyles.secondaryButton}
                    disabled={disabled}
                    aria-label={t(
                      "settings.keyboard.changeAria",
                      "Change shortcut for {{action}}",
                      { action: title },
                    )}
                    aria-pressed={capturing}
                    onClick={() => {
                      setError(null);
                      setCapturingId(capturing ? null : action.id);
                    }}
                  >
                    {capturing
                      ? t("settings.keyboard.cancelCapture", "Cancel")
                      : t("settings.keyboard.change", "Change")}
                  </button>
                  <button
                    type="button"
                    className={managementStyles.secondaryButton}
                    disabled={disabled || isDefault}
                    aria-label={t(
                      "settings.keyboard.resetAria",
                      "Reset shortcut for {{action}}",
                      { action: title },
                    )}
                    onClick={() => {
                      setError(null);
                      setCapturingId(null);
                      void save(withKeybinding(overrides, action.id, action.defaultChord));
                    }}
                  >
                    {t("settings.keyboard.reset", "Reset")}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {error ? (
        <p className={managementStyles.note} role="alert">
          {error}
        </p>
      ) : null}

      {conflict ? (
        <Dialog
          role="alertdialog"
          labelledBy="keybinding-conflict-title"
          className={styles.conflictDialog}
          backdropClassName={styles.backdrop}
          onClose={() => setConflict(null)}
        >
          <h2 id="keybinding-conflict-title">
            {t("settings.keyboard.conflictTitle", "Shortcut already in use")}
          </h2>
          <p>
            {t(
              "settings.keyboard.conflictBody",
              "{{chord}} is already assigned to {{action}}. Replace it and unbind the other action?",
              {
                chord: formatChord(conflict.chord),
                action: t(conflict.existing.titleKey, conflict.existing.title),
              },
            )}
          </p>
          <div className={styles.conflictActions}>
            <button
              type="button"
              className={managementStyles.secondaryButton}
              onClick={() => setConflict(null)}
            >
              {t("settings.keyboard.cancel", "Cancel")}
            </button>
            <button
              type="button"
              className={managementStyles.primaryButton}
              onClick={() => void replace()}
            >
              {t("settings.keyboard.replace", "Replace")}
            </button>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

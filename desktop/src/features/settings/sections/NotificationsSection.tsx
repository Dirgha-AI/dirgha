/**
 * Notifications — machine-local preferences (the desktop half of the
 * taxonomy's reference-only "Notifications settings" row). Toggles apply
 * immediately and persist on this machine only, like Language; they steer
 * which in-app/desktop signals the shell may raise, and never reach the
 * server or another workspace.
 *
 * Each preference is a declared row in the desktop settings schema
 * (`settingsForSection("notifications")`); this component reads and writes
 * through `notifications/prefs` — the same adapter the approval flow uses — so
 * the toggles here, the quiet-hours window, and the approval-flow's
 * `shouldDeliver` all observe one envelope. The label, default, validation and
 * legacy key therefore live in the schema, not here.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

import { SETTINGS_ANCHORS } from "../settingsAnchors";
import {
  loadNotificationPrefs,
  saveNotificationPrefs,
  type NotificationPrefs,
  type QuietHours,
} from "../../notifications/prefs";
import styles from "../../management/ManagementWorkspace.module.css";

export {
  DEFAULT_NOTIFICATION_PREFS,
  DEFAULT_QUIET_HOURS,
  isWithinQuietHours,
  loadNotificationPrefs,
  NOTIFICATION_PREFS_KEY,
  saveNotificationPrefs,
  shouldDeliver,
  type NotificationPrefs,
  type QuietHours,
} from "../../notifications/prefs";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function NotificationsSection() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<NotificationPrefs>(() =>
    loadNotificationPrefs(browserStorage()),
  );

  const apply = (updater: (current: NotificationPrefs) => NotificationPrefs) => {
    setPrefs((current) => {
      const next = updater(current);
      saveNotificationPrefs(browserStorage(), next);
      return next;
    });
  };
  const update = (patch: Partial<NotificationPrefs>) =>
    apply((current) => ({ ...current, ...patch }));
  const updateQuietHours = (patch: Partial<QuietHours>) =>
    apply((current) => ({
      ...current,
      quietHours: { ...current.quietHours, ...patch },
    }));

  return (
    <section id={SETTINGS_ANCHORS.notifications} className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.notifications.title", "Notifications")}</h2>
        </div>
      </header>
      <div className={styles.formGrid}>
        <label className={styles.checkboxField}>
          <input
            type="checkbox"
            checked={prefs.approvals}
            onChange={(event) => update({ approvals: event.target.checked })}
          />{" "}
          {t("settings.notifications.approvals", "Approval requests")}
        </label>
        <label className={styles.checkboxField}>
          <input
            type="checkbox"
            checked={prefs.taskComplete}
            onChange={(event) => update({ taskComplete: event.target.checked })}
          />{" "}
          {t("settings.notifications.taskComplete", "Run finished")}
        </label>
        <label className={styles.checkboxField}>
          <input
            type="checkbox"
            checked={prefs.errors}
            onChange={(event) => update({ errors: event.target.checked })}
          />{" "}
          {t("settings.notifications.errors", "Errors")}
        </label>
        <label className={styles.checkboxField}>
          <input
            type="checkbox"
            checked={prefs.sound}
            onChange={(event) => update({ sound: event.target.checked })}
          />{" "}
          {t("settings.notifications.sound", "Sound")}
        </label>
      </div>
      <fieldset className={styles.formGrid}>
        <legend>
          {t("settings.notifications.quietHours", "Quiet hours")}
        </legend>
        <label className={`${styles.checkboxField} ${styles.wideField}`}>
          <input
            type="checkbox"
            checked={prefs.quietHours.enabled}
            onChange={(event) =>
              updateQuietHours({ enabled: event.target.checked })
            }
          />{" "}
          {t(
            "settings.notifications.quietHoursEnable",
            "Silence desktop alerts between",
          )}
        </label>
        <label>
          {t("settings.notifications.quietHoursFrom", "From")}{" "}
          <input
            type="time"
            value={prefs.quietHours.start}
            disabled={!prefs.quietHours.enabled}
            onChange={(event) => updateQuietHours({ start: event.target.value })}
          />
        </label>
        <label>
          {t("settings.notifications.quietHoursTo", "To")}{" "}
          <input
            type="time"
            value={prefs.quietHours.end}
            disabled={!prefs.quietHours.enabled}
            onChange={(event) => updateQuietHours({ end: event.target.value })}
          />
        </label>
      </fieldset>
      <p className={styles.note}>
        {t(
          "settings.notifications.note",
          "Applies immediately and is saved on this machine only. " +
            "Quiet hours silence desktop alerts but keep them in the in-app list. " +
            "Approval requests still block the gated action until decided, " +
            "whether or not this signal is on.",
        )}
      </p>
    </section>
  );
}
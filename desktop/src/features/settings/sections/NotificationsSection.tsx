/**
 * Notifications — machine-local preferences (the desktop half of the
 * taxonomy's reference-only "Notifications settings" row). Toggles apply
 * immediately and persist on this machine only, like Language; they steer
 * which in-app/desktop signals the shell may raise, and never reach the
 * server or another workspace. Corrupt stored values fall back to the
 * defaults instead of breaking the settings dialog.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

import { SETTINGS_ANCHORS } from "../settingsAnchors";
import styles from "../../management/ManagementWorkspace.module.css";

export const NOTIFICATION_PREFS_KEY = "dirgha.notificationPrefs.v1";

export interface NotificationPrefs {
  /** A tool/action is waiting for this user's approval. */
  approvals: boolean;
  /** An agent task finished (success or failure summary available). */
  taskComplete: boolean;
  /** A run or connection failed and needs attention. */
  errors: boolean;
  /** Play a sound with notifications that allow it. */
  sound: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  approvals: true,
  taskComplete: true,
  errors: true,
  sound: false,
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function loadNotificationPrefs(
  storage: StorageLike | null | undefined,
): NotificationPrefs {
  try {
    const raw = storage?.getItem(NOTIFICATION_PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS };
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
    return {
      approvals: typeof parsed.approvals === "boolean" ? parsed.approvals : DEFAULT_NOTIFICATION_PREFS.approvals,
      taskComplete:
        typeof parsed.taskComplete === "boolean" ? parsed.taskComplete : DEFAULT_NOTIFICATION_PREFS.taskComplete,
      errors: typeof parsed.errors === "boolean" ? parsed.errors : DEFAULT_NOTIFICATION_PREFS.errors,
      sound: typeof parsed.sound === "boolean" ? parsed.sound : DEFAULT_NOTIFICATION_PREFS.sound,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }
}

export function saveNotificationPrefs(
  storage: StorageLike | null | undefined,
  prefs: NotificationPrefs,
): void {
  try {
    storage?.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage can be unavailable (private mode, quota). The toggle still
    // applies for this session; failing the click would be worse.
  }
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function NotificationsSection() {
  const { t } = useTranslation();
  const [prefs, setPrefs] = useState<NotificationPrefs>(() => loadNotificationPrefs(browserStorage()));

  const update = (patch: Partial<NotificationPrefs>) => {
    setPrefs((current) => {
      const next = { ...current, ...patch };
      saveNotificationPrefs(browserStorage(), next);
      return next;
    });
  };

  return (
    <section id={SETTINGS_ANCHORS.notifications} className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.notifications.title", "Notifications")}</h2>
        </div>
      </header>
      <div className={styles.formGrid}>
        <label>
          <input
            type="checkbox"
            checked={prefs.approvals}
            onChange={(event) => update({ approvals: event.target.checked })}
          />{" "}
          {t("settings.notifications.approvals", "Approval requests")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={prefs.taskComplete}
            onChange={(event) => update({ taskComplete: event.target.checked })}
          />{" "}
          {t("settings.notifications.taskComplete", "Task completion")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={prefs.errors}
            onChange={(event) => update({ errors: event.target.checked })}
          />{" "}
          {t("settings.notifications.errors", "Errors")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={prefs.sound}
            onChange={(event) => update({ sound: event.target.checked })}
          />{" "}
          {t("settings.notifications.sound", "Sound")}
        </label>
      </div>
      <p className={styles.note}>
        {t(
          "settings.notifications.note",
          "Applies immediately and is saved on this machine only. " +
            "Approval requests still block the gated action until decided, " +
            "whether or not this signal is on.",
        )}
      </p>
    </section>
  );
}

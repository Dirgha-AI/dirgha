/**
 * Notifications — machine-local preferences (the desktop half of the
 * taxonomy's reference-only "Notifications settings" row). Toggles apply
 * immediately and persist on this machine only, like Language; they steer
 * which in-app/desktop signals the shell may raise, and never reach the
 * server or another workspace.
 *
 * The four rows are not written out here: they come from the desktop settings
 * schema (`settingsForSection("notifications")`), so the label, default,
 * validation and storage key live in one declaration and this component only
 * decides how a boolean is drawn. Adding a signal is one schema row.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

import {
  settingsForSection,
  type DesktopSettingDeclaration,
} from "../../../app/settings/schema";
import {
  readSetting,
  writeSettings,
  type SettingsStorage,
} from "../../../app/settings/store";
import styles from "../../management/ManagementWorkspace.module.css";

const PREFIX = "notifications.";
const DECLARATIONS: readonly DesktopSettingDeclaration[] =
  settingsForSection("notifications");

function suffix(declaration: DesktopSettingDeclaration): string {
  return declaration.key.slice(PREFIX.length);
}

export type NotificationPrefs = Record<
  "approvals" | "taskComplete" | "errors" | "sound",
  boolean
>;

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = Object.fromEntries(
  DECLARATIONS.map((declaration) => [
    suffix(declaration),
    declaration.validate(declaration.default) as boolean,
  ]),
) as NotificationPrefs;

type StorageLike = SettingsStorage | null | undefined;

export function loadNotificationPrefs(
  storage: StorageLike,
): NotificationPrefs {
  const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
  for (const declaration of DECLARATIONS) {
    try {
      prefs[suffix(declaration) as keyof NotificationPrefs] = readSetting<
        boolean
      >(declaration.key, storage);
    } catch {
      // Unreadable storage keeps the declared default for this row.
    }
  }
  return prefs;
}

export function saveNotificationPrefs(
  storage: StorageLike,
  prefs: NotificationPrefs,
): void {
  const patch: Record<string, unknown> = {};
  for (const declaration of DECLARATIONS) {
    patch[declaration.key] = prefs[suffix(declaration) as keyof NotificationPrefs];
  }
  try {
    writeSettings(patch, storage);
  } catch {
    // Storage can be unavailable (private mode, quota). The toggle still
    // applies for this session; failing the click would be worse.
  }
}

function browserStorage(): StorageLike {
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

  const update = (key: keyof NotificationPrefs, value: boolean) => {
    const next = { ...prefs, [key]: value };
    saveNotificationPrefs(browserStorage(), next);
    setPrefs(next);
  };

  return (
    <section className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.notifications.title", "Notifications")}</h2>
        </div>
      </header>
      <div className={styles.formGrid}>
        {DECLARATIONS.map((declaration) => {
          const key = suffix(declaration) as keyof NotificationPrefs;
          return (
            <label key={declaration.key}>
              <input
                type="checkbox"
                checked={prefs[key]}
                onChange={(event) => update(key, event.target.checked)}
              />{" "}
              {t(`settings.notifications.${key}`, declaration.label)}
            </label>
          );
        })}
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

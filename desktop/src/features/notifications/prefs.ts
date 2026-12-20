/**
 * Machine-local notification preferences: per-category switches, sound and
 * quiet hours. They never reach the server or another workspace.
 *
 * The single source of truth for these values is the desktop settings schema
 * (`desktop/src/app/settings/schema.ts`): each field is a declared row with a
 * default, a validator and a legacy key, persisted through the one validated
 * envelope in `app/settings/store.ts`. This module is a thin adapter so the
 * approval flow and the Settings UI read and write the *same* envelope instead
 * of a separate `dirgha.notificationPrefs.v1` blob — the pre-schema key is kept
 * only so `store.ts` can migrate an older install on first read.
 */

import { settingDefault } from "../../app/settings/schema";
import { readSetting, writeSettings } from "../../app/settings/store";
import type { NotificationCategory } from "./types";

/** The pre-schema key; kept for migration and for tests that seed legacy data. */
export const NOTIFICATION_PREFS_KEY = "dirgha.notificationPrefs.v1";

export interface QuietHours {
  enabled: boolean;
  /** Local wall-clock "HH:MM". */
  start: string;
  end: string;
}

export interface NotificationPrefs {
  /** A tool/action is waiting for this user's approval. */
  approvals: boolean;
  /** An agent task finished (success or failure summary available). */
  taskComplete: boolean;
  /** A run or connection failed and needs attention. */
  errors: boolean;
  /** Play a sound with notifications that allow it. */
  sound: boolean;
  /** Suppress OS notifications inside the window; the center keeps them. */
  quietHours: QuietHours;
}

export const DEFAULT_QUIET_HOURS: QuietHours = {
  enabled: settingDefault<boolean>("notifications.quietHours.enabled"),
  start: settingDefault<string>("notifications.quietHours.start"),
  end: settingDefault<string>("notifications.quietHours.end"),
};

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  approvals: settingDefault<boolean>("notifications.approvals"),
  taskComplete: settingDefault<boolean>("notifications.taskComplete"),
  errors: settingDefault<boolean>("notifications.errors"),
  sound: settingDefault<boolean>("notifications.sound"),
  quietHours: DEFAULT_QUIET_HOURS,
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** "HH:MM" on a 24-hour clock, or null when the text is not a real time. */
export function parseClockTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function loadNotificationPrefs(
  storage: StorageLike | null | undefined,
): NotificationPrefs {
  return {
    approvals: readSetting<boolean>("notifications.approvals", storage ?? undefined),
    taskComplete: readSetting<boolean>(
      "notifications.taskComplete",
      storage ?? undefined,
    ),
    errors: readSetting<boolean>("notifications.errors", storage ?? undefined),
    sound: readSetting<boolean>("notifications.sound", storage ?? undefined),
    quietHours: {
      enabled: readSetting<boolean>(
        "notifications.quietHours.enabled",
        storage ?? undefined,
      ),
      start: readSetting<string>(
        "notifications.quietHours.start",
        storage ?? undefined,
      ),
      end: readSetting<string>(
        "notifications.quietHours.end",
        storage ?? undefined,
      ),
    },
  };
}

export function saveNotificationPrefs(
  storage: StorageLike | null | undefined,
  prefs: NotificationPrefs,
): void {
  writeSettings(
    {
      "notifications.approvals": prefs.approvals,
      "notifications.taskComplete": prefs.taskComplete,
      "notifications.errors": prefs.errors,
      "notifications.sound": prefs.sound,
      "notifications.quietHours.enabled": prefs.quietHours.enabled,
      "notifications.quietHours.start": prefs.quietHours.start,
      "notifications.quietHours.end": prefs.quietHours.end,
    },
    storage ?? undefined,
  );
}

/**
 * Whether `at` falls inside the quiet window. Overnight windows (start later
 * than end) wrap midnight. An equal start and end is no window at all, and an
 * unparseable time never silences anything.
 */
export function isWithinQuietHours(quietHours: QuietHours, at: Date): boolean {
  if (!quietHours.enabled) return false;
  const start = parseClockTime(quietHours.start);
  const end = parseClockTime(quietHours.end);
  if (start === null || end === null || start === end) return false;
  const minutes = at.getHours() * 60 + at.getMinutes();
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

export type DeliverySuppression = "category-disabled" | "quiet-hours";

export interface DeliveryDecision {
  deliver: boolean;
  suppression?: DeliverySuppression;
}

const CATEGORY_PREF: Record<
  NotificationCategory,
  keyof Pick<NotificationPrefs, "approvals" | "taskComplete" | "errors">
> = {
  approval: "approvals",
  runFinished: "taskComplete",
  error: "errors",
};

/** Whether the category switch allows the signal at all. Quiet hours only
 * suppress OS delivery; the in-app inbox still records the entry. */
export function isCategoryEnabled(
  prefs: NotificationPrefs,
  category: NotificationCategory,
): boolean {
  return prefs[CATEGORY_PREF[category]];
}

/** Category switch first, then quiet hours: both must allow OS delivery. */
export function shouldDeliver(
  prefs: NotificationPrefs,
  category: NotificationCategory,
  at: Date,
): DeliveryDecision {
  if (!prefs[CATEGORY_PREF[category]]) {
    return { deliver: false, suppression: "category-disabled" };
  }
  if (isWithinQuietHours(prefs.quietHours, at)) {
    return { deliver: false, suppression: "quiet-hours" };
  }
  return { deliver: true };
}
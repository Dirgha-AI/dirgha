/**
 * Machine-local notification preferences: per-category switches, sound and
 * quiet hours. They never reach the server or another workspace, and corrupt
 * stored values fall back to the defaults instead of breaking the settings
 * dialog (the same contract as appearance and language).
 */

import type { NotificationCategory } from "./types";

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
  enabled: false,
  start: "22:00",
  end: "07:00",
};

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  approvals: true,
  taskComplete: true,
  errors: true,
  sound: false,
  quietHours: DEFAULT_QUIET_HOURS,
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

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

function normalizeQuietHours(value: unknown): QuietHours {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ...DEFAULT_QUIET_HOURS };
  }
  const record = value as Record<string, unknown>;
  return {
    enabled: asBoolean(record.enabled, DEFAULT_QUIET_HOURS.enabled),
    start:
      parseClockTime(record.start) === null
        ? DEFAULT_QUIET_HOURS.start
        : (record.start as string),
    end:
      parseClockTime(record.end) === null
        ? DEFAULT_QUIET_HOURS.end
        : (record.end as string),
  };
}

export function loadNotificationPrefs(
  storage: StorageLike | null | undefined,
): NotificationPrefs {
  try {
    const raw = storage?.getItem(NOTIFICATION_PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS, quietHours: { ...DEFAULT_QUIET_HOURS } };
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
    return {
      approvals: asBoolean(parsed.approvals, DEFAULT_NOTIFICATION_PREFS.approvals),
      taskComplete: asBoolean(
        parsed.taskComplete,
        DEFAULT_NOTIFICATION_PREFS.taskComplete,
      ),
      errors: asBoolean(parsed.errors, DEFAULT_NOTIFICATION_PREFS.errors),
      sound: asBoolean(parsed.sound, DEFAULT_NOTIFICATION_PREFS.sound),
      quietHours: normalizeQuietHours(parsed.quietHours),
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS, quietHours: { ...DEFAULT_QUIET_HOURS } };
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

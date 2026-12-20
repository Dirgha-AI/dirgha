import { describe, expect, it } from "vitest";

import {
  DEFAULT_NOTIFICATION_PREFS,
  DEFAULT_QUIET_HOURS,
  isWithinQuietHours,
  loadNotificationPrefs,
  NOTIFICATION_PREFS_KEY,
  saveNotificationPrefs,
  shouldDeliver,
  type NotificationPrefs,
} from "./prefs";
import { DESKTOP_SETTINGS_KEY } from "../../app/settings/store";
import type { NotificationCategory } from "./types";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

function at(hours: number, minutes = 0): Date {
  return new Date(2026, 11, 19, hours, minutes);
}

function prefs(patch: Partial<NotificationPrefs> = {}): NotificationPrefs {
  return { ...DEFAULT_NOTIFICATION_PREFS, ...patch };
}

describe("notification prefs", () => {
  it("defaults when storage is empty or unavailable", () => {
    expect(loadNotificationPrefs(memoryStorage())).toEqual(DEFAULT_NOTIFICATION_PREFS);
    expect(loadNotificationPrefs(null)).toEqual(DEFAULT_NOTIFICATION_PREFS);
  });

  it("persists and reads every field back, quiet hours included", () => {
    const storage = memoryStorage();
    const next = prefs({
      approvals: false,
      sound: true,
      quietHours: { enabled: true, start: "21:30", end: "06:15" },
    });
    saveNotificationPrefs(storage, next);
    // One validated envelope for every desktop preference, not one key per
    // feature; defaults are omitted.
    const stored = JSON.parse(storage.values.get(DESKTOP_SETTINGS_KEY) ?? "{}");
    expect(stored.values).toMatchObject({
      "notifications.approvals": false,
      "notifications.sound": true,
      "notifications.quietHours.enabled": true,
      "notifications.quietHours.start": "21:30",
      "notifications.quietHours.end": "06:15",
    });
    expect(loadNotificationPrefs(storage)).toEqual(next);
  });

  it("survives corrupt or partial stored JSON", () => {
    expect(loadNotificationPrefs(memoryStorage({ [NOTIFICATION_PREFS_KEY]: "{oops" }))).toEqual(
      DEFAULT_NOTIFICATION_PREFS,
    );
    expect(
      loadNotificationPrefs(memoryStorage({ [NOTIFICATION_PREFS_KEY]: JSON.stringify({ sound: true }) })),
    ).toEqual({ ...DEFAULT_NOTIFICATION_PREFS, sound: true });
  });

  it("normalizes malformed quiet hours instead of trusting them", () => {
    const loaded = loadNotificationPrefs(
      memoryStorage({
        [NOTIFICATION_PREFS_KEY]: JSON.stringify({
          quietHours: { enabled: true, start: "25:99", end: "seven" },
        }),
      }),
    );
    expect(loaded.quietHours).toEqual({
      enabled: true,
      start: DEFAULT_QUIET_HOURS.start,
      end: DEFAULT_QUIET_HOURS.end,
    });
  });

  it("matches a daytime quiet window at its edges", () => {
    const window = { enabled: true, start: "09:00", end: "17:00" };
    expect(isWithinQuietHours(window, at(8, 59))).toBe(false);
    expect(isWithinQuietHours(window, at(9, 0))).toBe(true);
    expect(isWithinQuietHours(window, at(12, 30))).toBe(true);
    expect(isWithinQuietHours(window, at(17, 0))).toBe(false);
  });

  it("wraps an overnight quiet window across midnight", () => {
    const window = { enabled: true, start: "22:00", end: "07:00" };
    expect(isWithinQuietHours(window, at(22, 0))).toBe(true);
    expect(isWithinQuietHours(window, at(23, 45))).toBe(true);
    expect(isWithinQuietHours(window, at(2, 0))).toBe(true);
    expect(isWithinQuietHours(window, at(7, 0))).toBe(false);
    expect(isWithinQuietHours(window, at(12, 0))).toBe(false);
  });

  it("treats disabled, equal or invalid windows as no quiet period", () => {
    expect(isWithinQuietHours({ ...DEFAULT_QUIET_HOURS, enabled: false }, at(23))).toBe(false);
    expect(isWithinQuietHours({ enabled: true, start: "10:00", end: "10:00" }, at(10))).toBe(false);
    expect(isWithinQuietHours({ enabled: true, start: "nope", end: "07:00" }, at(2))).toBe(false);
  });

  it("decides delivery per category, then quiet hours", () => {
    const categories: NotificationCategory[] = ["approval", "runFinished", "error"];
    for (const category of categories) {
      expect(shouldDeliver(prefs(), category, at(12)).deliver).toBe(true);
    }
    expect(
      shouldDeliver(prefs({ approvals: false }), "approval", at(12)),
    ).toEqual({ deliver: false, suppression: "category-disabled" });
    expect(
      shouldDeliver(
        prefs({ quietHours: { enabled: true, start: "22:00", end: "07:00" } }),
        "error",
        at(23),
      ),
    ).toEqual({ deliver: false, suppression: "quiet-hours" });
    // A category switch that is off wins over quiet hours as the reason.
    expect(
      shouldDeliver(
        prefs({
          errors: false,
          quietHours: { enabled: true, start: "22:00", end: "07:00" },
        }),
        "error",
        at(23),
      ).suppression,
    ).toBe("category-disabled");
  });
});

/**
 * The store is the only writer, so these tests are about the guarantees a
 * caller is allowed to rely on: total reads, one envelope, validation before
 * storage, explicit defaults removed, unknown keys dropped, and the
 * pre-schema keys carried forward exactly once.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DESKTOP_SETTINGS, settingDefault } from "./schema";
import {
  DESKTOP_SETTINGS_KEY,
  __resetSettingsStoreForTests,
  readDesktopSettings,
  readSetting,
  readSettingGroup,
  readStoredSetting,
  resetSetting,
  settingsSnapshotForSection,
  subscribeToDesktopSettings,
  writeSetting,
  writeSettings,
} from "./store";

function envelope(): { values: Record<string, unknown> } {
  const raw = window.localStorage.getItem(DESKTOP_SETTINGS_KEY);
  expect(raw).toBeTruthy();
  return JSON.parse(raw as string) as { values: Record<string, unknown> };
}

beforeEach(() => {
  window.localStorage.clear();
  __resetSettingsStoreForTests();
});

afterEach(() => {
  window.localStorage.clear();
  __resetSettingsStoreForTests();
  vi.restoreAllMocks();
});

describe("defaults", () => {
  it("answers the full validated set on an empty machine", () => {
    const values = readDesktopSettings();
    for (const setting of DESKTOP_SETTINGS) {
      expect(values[setting.key]).toEqual(setting.validate(setting.default));
    }
  });

  it("works with no storage at all (private mode, tests)", () => {
    expect(readDesktopSettings(null)["appearance.fontSize"]).toBe(14);
    expect(writeSetting("appearance.fontSize", 20, null)).toBe(20);
    expect(readSetting("appearance.fontSize", null)).toBe(14);
  });
});

describe("round-trip", () => {
  it("persists one value without disturbing the others", () => {
    writeSetting("appearance.fontSize", 18);
    writeSetting("composer.busyEnter", "queue");
    expect(readSetting("appearance.fontSize")).toBe(18);
    expect(readSetting("composer.busyEnter")).toBe("queue");
    expect(readSetting("appearance.theme")).toBe("system");
    expect(envelope().values).toEqual({
      "appearance.fontSize": 18,
      "composer.busyEnter": "queue",
    });
  });

  it("validates before writing", () => {
    expect(writeSetting("appearance.fontSize", 999)).toBe(22);
    expect(envelope().values["appearance.fontSize"]).toBe(22);
    expect(writeSetting("appearance.theme", "chartreuse")).toBe("system");
  });

  it("removes an explicit entry when it returns to the default", () => {
    writeSetting("appearance.fontSize", 18);
    expect(envelope().values).toHaveProperty("appearance.fontSize");
    writeSetting("appearance.fontSize", 14);
    expect(envelope().values).not.toHaveProperty("appearance.fontSize");
    expect(readSetting("appearance.fontSize")).toBe(14);
  });

  it("keeps consecutive writes coherent through the read cache", () => {
    writeSetting("appearance.fontSize", 16);
    expect(readSetting("appearance.fontSize")).toBe(16);
    writeSetting("appearance.fontSize", 20);
    expect(readSetting("appearance.fontSize")).toBe(20);
  });

  it("writes a batch in one envelope update", () => {
    writeSettings({
      "notifications.approvals": false,
      "notifications.sound": true,
    });
    expect(readSetting("notifications.approvals")).toBe(false);
    expect(readSetting("notifications.sound")).toBe(true);
    expect(Object.keys(envelope().values).sort()).toEqual([
      "notifications.approvals",
      "notifications.sound",
    ]);
  });

  it("resets one setting to its declared default", () => {
    writeSetting("transcript.mode", "verbose");
    resetSetting("transcript.mode");
    expect(readSetting("transcript.mode")).toBe("normal");
    expect(envelope().values).not.toHaveProperty("transcript.mode");
  });

  it("distinguishes never-chosen from chosen", () => {
    expect(readStoredSetting("locale")).toBeUndefined();
    writeSetting("locale", "zh-CN");
    expect(readStoredSetting("locale")).toBe("zh-CN");
  });

  it("notifies subscribers after a write, and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToDesktopSettings(listener);
    writeSetting("appearance.fontSize", 17);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeSetting("appearance.fontSize", 18);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("fail closed", () => {
  it("repairs a corrupt envelope to the defaults", () => {
    window.localStorage.setItem(DESKTOP_SETTINGS_KEY, "{not json");
    expect(readDesktopSettings()["appearance.theme"]).toBe("system");
    expect(envelope().values).toEqual({});
  });

  it("drops unknown keys from a future or older build", () => {
    window.localStorage.setItem(
      DESKTOP_SETTINGS_KEY,
      JSON.stringify({
        values: { "appearance.fontSize": 18, "future.setting": true },
      }),
    );
    const values = readDesktopSettings();
    expect(values["appearance.fontSize"]).toBe(18);
    expect(values).not.toHaveProperty("future.setting");
  });

  it("accepts a flat envelope written by an early build", () => {
    window.localStorage.setItem(
      DESKTOP_SETTINGS_KEY,
      JSON.stringify({ "appearance.fontSize": 19 }),
    );
    expect(readSetting("appearance.fontSize")).toBe(19);
  });
});

describe("migration from the pre-schema keys", () => {
  beforeEach(() => {
    window.localStorage.setItem(
      "deepcode.desktop.appearance.v1",
      JSON.stringify({ theme: "dark", fontSize: 18, conversationWidth: "70" }),
    );
    window.localStorage.setItem(
      "deepcode.desktop.composer.v1",
      JSON.stringify({ busyEnter: "queue" }),
    );
    window.localStorage.setItem("deepcode.desktop.transcriptMode", "verbose");
    window.localStorage.setItem(
      "deepcode.desktop.agents.refresh.v1",
      JSON.stringify({ intervalMs: 60_000 }),
    );
    window.localStorage.setItem(
      "dirgha.notificationPrefs.v1",
      JSON.stringify({
        sound: true,
        approvals: false,
        quietHours: { enabled: true, start: "21:30", end: "06:45" },
      }),
    );
    window.localStorage.setItem("deepcode.desktop.locale.v1", "zh-CN");
  });

  it("carries every legacy value into one envelope", () => {
    const values = readDesktopSettings();
    expect(values["appearance.theme"]).toBe("dark");
    expect(values["appearance.fontSize"]).toBe(18);
    expect(values["appearance.conversationWidth"]).toBe(70);
    expect(values["composer.busyEnter"]).toBe("queue");
    expect(values["transcript.mode"]).toBe("verbose");
    expect(values["agents.refreshInterval"]).toBe(60_000);
    expect(values["notifications.sound"]).toBe(true);
    expect(values["notifications.approvals"]).toBe(false);
    expect(values["notifications.quietHours.enabled"]).toBe(true);
    expect(values["notifications.quietHours.start"]).toBe("21:30");
    expect(values["notifications.quietHours.end"]).toBe("06:45");
    expect(values["locale"]).toBe("zh-CN");
  });

  it("writes the envelope once and keeps the old keys for a rollback", () => {
    readDesktopSettings();
    expect(envelope().values["transcript.mode"]).toBe("verbose");
    // A second read is served from the cache: no re-migration, no extra read
    // of the envelope, and the legacy keys are left where they were.
    const getItem = vi.spyOn(window.localStorage, "getItem");
    readDesktopSettings();
    expect(
      getItem.mock.calls.filter(([key]) => key === DESKTOP_SETTINGS_KEY),
    ).toHaveLength(0);
    expect(window.localStorage.getItem("deepcode.desktop.transcriptMode")).toBe(
      "verbose",
    );
  });

  it("validates a bad legacy value to the declared default", () => {
    window.localStorage.setItem(
      "deepcode.desktop.appearance.v1",
      JSON.stringify({ theme: "chartreuse", fontSize: "huge" }),
    );
    const values = readDesktopSettings();
    expect(values["appearance.theme"]).toBe("system");
    expect(values["appearance.fontSize"]).toBe(14);
  });

  it("ignores a corrupt legacy payload instead of failing the read", () => {
    window.localStorage.setItem("deepcode.desktop.appearance.v1", "{not json");
    expect(readDesktopSettings()["appearance.theme"]).toBe("system");
  });
});

describe("grouped reads", () => {
  it("reads one prefix as suffix-keyed values", () => {
    writeSetting("appearance.fontSize", 18);
    const group = readSettingGroup("appearance");
    expect(group.fontSize).toBe(18);
    expect(group.theme).toBe("system");
    expect(group).not.toHaveProperty("appearance.fontSize");
  });

  it("snapshots one settings section with its declarations", () => {
    const rows = settingsSnapshotForSection("notifications");
    expect(rows).toHaveLength(7);
    for (const row of rows) {
      expect(row.declaration.section).toBe("notifications");
      expect(row.value).toBe(settingDefault(row.declaration.key));
    }
  });
});

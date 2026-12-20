/**
 * The schema is the contract every other module reads, so these tests are
 * about properties of the whole table rather than one setting: unique keys,
 * total validators, real sections, and the value domains that are also
 * declared elsewhere (locale, theme) staying in step.
 */

import { describe, expect, it } from "vitest";

import { LOCALES } from "../i18n";
import { THEME_PREFERENCES, CONVERSATION_WIDTH_RANGE } from "../appearance";
import { SETTINGS_SECTIONS } from "../../features/settings/settingsSections";
import {
  DESKTOP_LOCALES,
  DESKTOP_SETTINGS,
  isDesktopSettingKey,
  settingDeclaration,
  settingDefault,
  settingsForSection,
  stringMap,
} from "./schema";

describe("desktop settings schema", () => {
  it("declares every key exactly once, in dotted form", () => {
    const keys = DESKTOP_SETTINGS.map((setting) => setting.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      // `locale` is the one top-level preference; the rest are grouped, and
      // nested groups (quiet hours) add a second dot.
      expect(key).toMatch(/^[a-z]+(\.[a-zA-Z]+)*$/);
    }
  });

  it("files every setting under a section the dialog actually renders", () => {
    const sectionIds = new Set(SETTINGS_SECTIONS.map((section) => section.id));
    for (const setting of DESKTOP_SETTINGS) {
      expect(sectionIds.has(setting.section)).toBe(true);
    }
  });

  it("has defaults that survive their own validator", () => {
    for (const setting of DESKTOP_SETTINGS) {
      expect(setting.validate(setting.default)).toEqual(setting.default);
      expect(settingDefault(setting.key)).toEqual(setting.default);
    }
  });

  it("validates anything without throwing (fail closed to a usable value)", () => {
    const hostile = [
      null,
      undefined,
      NaN,
      Infinity,
      -Infinity,
      "",
      "not a value",
      {},
      { nested: true },
      [],
      [1, 2, 3],
      true,
      false,
      0,
      -1,
      1e12,
    ];
    for (const setting of DESKTOP_SETTINGS) {
      for (const value of hostile) {
        expect(() => setting.validate(value)).not.toThrow();
        expect(setting.validate(value)).toBeDefined();
      }
    }
  });

  it("clamps numeric rows into their declared range", () => {
    expect(settingDeclaration("appearance.fontSize").validate(999)).toBe(22);
    expect(settingDeclaration("appearance.fontSize").validate(-5)).toBe(11);
    expect(
      settingDeclaration("appearance.conversationWidth").validate(
        CONVERSATION_WIDTH_RANGE.max + 40,
      ),
    ).toBe(CONVERSATION_WIDTH_RANGE.max);
    expect(
      settingDeclaration("appearance.conversationWidth").validate("75"),
    ).toBe(75);
    expect(settingDeclaration("agents.refreshInterval").validate(7_000)).toBe(
      15_000,
    );
    expect(settingDeclaration("agents.refreshInterval").validate(60_000)).toBe(
      60_000,
    );
  });

  it("rejects unknown enum values and translates legacy theme names", () => {
    const theme = settingDeclaration("appearance.theme");
    expect(theme.validate("chartreuse")).toBe("system");
    expect(theme.validate("claude")).toBe("sand");
    expect(theme.validate("claude-dark")).toBe("sand-dark");
    expect(settingDeclaration("transcript.mode").validate("loud")).toBe(
      "normal",
    );
    expect(settingDeclaration("composer.busyEnter").validate("queue")).toBe(
      "queue",
    );
  });

  it("lists enum values including the default", () => {
    for (const setting of DESKTOP_SETTINGS) {
      if (setting.type !== "enum") continue;
      expect(setting.values).toBeDefined();
      expect(setting.values).toContain(setting.default as string);
    }
  });

  it("keeps the locale and theme domains in step with the modules that render them", () => {
    expect(DESKTOP_LOCALES).toEqual(LOCALES.map((locale) => locale.value));
    expect(THEME_PREFERENCES).toEqual(
      settingDeclaration("appearance.theme").values,
    );
  });

  it("keeps the keybinding map structural: strings in, junk out", () => {
    expect(
      stringMap({ "nav.settings": "Mod+,", bad: 3, long: "x".repeat(65) }),
    ).toEqual({ "nav.settings": "Mod+," });
    expect(stringMap(null)).toEqual({});
    expect(stringMap(["Mod+K"])).toEqual({});
  });

  it("exposes the notification rows as schema entries", () => {
    const rows = settingsForSection("notifications");
    const toggles = rows.filter(
      (row) => !row.key.startsWith("notifications.quietHours."),
    );
    expect(toggles).toHaveLength(4);
    expect(toggles.every((row) => row.type === "boolean")).toBe(true);
    const quiet = rows.filter((row) =>
      row.key.startsWith("notifications.quietHours."),
    );
    expect(quiet.map((row) => row.key)).toEqual([
      "notifications.quietHours.enabled",
      "notifications.quietHours.start",
      "notifications.quietHours.end",
    ]);
    expect(settingDeclaration("notifications.quietHours.enabled").validate(true)).toBe(true);
  });

  it("refuses to resolve an undeclared key", () => {
    expect(isDesktopSettingKey("appearance.theme")).toBe(true);
    expect(isDesktopSettingKey("appearance.unknown")).toBe(false);
    expect(() => settingDeclaration("appearance.unknown")).toThrow(
      /Unknown desktop setting/,
    );
  });
});

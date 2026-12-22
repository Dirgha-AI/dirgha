import { describe, expect, it } from "vitest";

import { SETTINGS_ANCHORS } from "./settingsAnchors";
import {
  SETTINGS_DEEP_LINK_PREFIX,
  SETTINGS_SEARCH_ENTRIES,
  findSettingsSearchEntryByAnchor,
  parseSettingsDeepLink,
  searchSettings,
  settingsDeepLink,
} from "./settingsSearch";
import { SETTINGS_SECTIONS } from "./settingsSections";

function flatEntries(query: string) {
  return searchSettings(query).flatMap((group) =>
    group.results.map((result) => result.entry),
  );
}

describe("settings search index", () => {
  it("covers every section with real section ids and unique ids/anchors", () => {
    const sectionIds = new Set(SETTINGS_SECTIONS.map((section) => section.id));
    const indexedSections = new Set(
      SETTINGS_SEARCH_ENTRIES.map((entry) => entry.sectionId),
    );
    for (const section of SETTINGS_SECTIONS) {
      expect(indexedSections.has(section.id)).toBe(true);
      expect(
        SETTINGS_SEARCH_ENTRIES.some(
          (entry) =>
            entry.id === `section.${section.id}` &&
            entry.title === section.label,
        ),
      ).toBe(true);
    }
    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      expect(sectionIds.has(entry.sectionId)).toBe(true);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.keywords.length).toBeGreaterThan(0);
      expect(entry.keys.length).toBeGreaterThan(0);
    }
    expect(new Set(SETTINGS_SEARCH_ENTRIES.map((entry) => entry.id)).size).toBe(
      SETTINGS_SEARCH_ENTRIES.length,
    );
    const anchors = SETTINGS_SEARCH_ENTRIES.map((entry) => entry.anchor).filter(
      (anchor): anchor is string => Boolean(anchor),
    );
    expect(new Set(anchors).size).toBe(anchors.length);
  });

  it("finds the Savvy card under General with its anchor and setting keys", () => {
    const groups = searchSettings("savvy");
    expect(groups.length).toBeGreaterThan(0);
    expect(groups[0].sectionId).toBe("general");
    const top = groups[0].results[0];
    expect(top.entry.title).toBe("Dirgha Computer Use (Savvy)");
    expect(top.entry.anchor).toBe(SETTINGS_ANCHORS.savvy);
    expect(top.entry.keys).toContain("savvy.enabled");
    expect(top.entry.keys).toContain("dirgha.savvy.enabled");
    expect(findSettingsSearchEntryByAnchor(SETTINGS_ANCHORS.savvy)?.title).toBe(
      "Dirgha Computer Use (Savvy)",
    );
  });

  it("finds the Policy section and describes its backed control-plane read", () => {
    const groups = searchSettings("policy");
    expect(groups.length).toBeGreaterThan(0);
    expect(groups[0].sectionId).toBe("policy");
    expect(groups[0].availability).toBe("available");
    expect(groups[0].results[0].entry.title).toBe("Policy");
    expect(groups[0].results[0].entry.anchor).toBeUndefined();
    expect(groups[0].results[0].entry.description).toMatch(/control plane/);
    expect(groups[0].results[0].entry.description).not.toMatch(
      /not available|not configured/i,
    );
  });

  it("keeps Git & PRs searchable as a backed Session-scoped section", () => {
    const groups = searchSettings("pull request");
    const git = groups.find((group) => group.sectionId === "git-prs");
    expect(git).toBeTruthy();
    expect(git?.availability).toBe("available");
    expect(git?.results[0].entry.description).toMatch(/Session/);
    expect(git?.results[0].entry.description).not.toMatch(
      /not available|not configured/i,
    );
  });

  it("matches labels, keywords, and setting keys across sections", () => {
    expect(searchSettings("theme")[0].results[0].entry.title).toBe("Appearance");
    expect(searchSettings("language")[0].results[0].entry.title).toBe(
      "Language",
    );
    expect(searchSettings("permissions")[0].results[0].entry.title).toBe(
      "Permissions",
    );
    expect(searchSettings("computer use")[0].results[0].entry.title).toBe(
      "Dirgha Computer Use (Savvy)",
    );

    const modelTitles = flatEntries("models").map((entry) => entry.title);
    expect(modelTitles).toEqual(
      expect.arrayContaining(["AI providers", "Agent model"]),
    );

    const keyTitles = flatEntries("security.accessPreset").map(
      (entry) => entry.title,
    );
    expect(keyTitles).toContain("Permissions");
  });

  it("groups results by section and orders groups/results by score", () => {
    const groups = searchSettings("model");
    expect(new Set(groups.map((group) => group.sectionId)).size).toBe(
      groups.length,
    );
    const topScores = groups.map((group) => group.results[0].score);
    expect(topScores).toEqual([...topScores].sort((left, right) => right - left));
    for (const group of groups) {
      const scores = group.results.map((result) => result.score);
      expect(scores).toEqual([...scores].sort((left, right) => right - left));
    }
  });

  it("returns no groups for blank or unmatched queries", () => {
    expect(searchSettings("")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("no-such-setting-zzzz")).toEqual([]);
  });
});

describe("settings deep links", () => {
  it("round-trips a section and card anchor", () => {
    const link = settingsDeepLink("general", SETTINGS_ANCHORS.savvy);
    expect(link).toBe(`${SETTINGS_DEEP_LINK_PREFIX}general/settings-savvy`);
    expect(parseSettingsDeepLink(link)).toEqual({
      sectionId: "general",
      anchor: "settings-savvy",
    });
    expect(parseSettingsDeepLink(settingsDeepLink("policy"))).toEqual({
      sectionId: "policy",
      anchor: null,
    });
  });

  it("normalizes legacy section ids and ignores unrelated hashes", () => {
    expect(parseSettingsDeepLink("#settings/models")).toEqual({
      sectionId: "agent-config",
      anchor: null,
    });
    expect(parseSettingsDeepLink("#settings/agent-presets")).toEqual({
      sectionId: "instructions",
      anchor: null,
    });
    expect(parseSettingsDeepLink("#thread/123")).toBeNull();
    expect(parseSettingsDeepLink("#settings/")).toBeNull();
    expect(parseSettingsDeepLink("")).toBeNull();
    expect(parseSettingsDeepLink(undefined)).toBeNull();
  });
});

import { expect, it } from "vitest";

import { normalizeSettingsSectionId } from "./settingsSectionMeta";
import {
  SETTINGS_GROUPS,
  settingsSectionsForGroup,
} from "./settingsSections";

it("uses the task-oriented taxonomy without changing Settings destinations", () => {
  expect(SETTINGS_GROUPS.map(({ id, label }) => ({ id, label }))).toEqual([
    { id: "agent", label: "Run" },
    { id: "review", label: "Train & serve" },
    { id: "organization", label: "Govern" },
  ]);

  expect(settingsSectionsForGroup("agent").map(({ id }) => id)).toEqual([
    "agent-config", "instructions", "skills", "plugins", "sessions", "git-prs",
  ]);
  expect(settingsSectionsForGroup("review").map(({ id }) => id)).toEqual([
    "repositories",
  ]);
  expect(settingsSectionsForGroup("organization").map(({ id }) => id)).toEqual([
    "general", "notifications", "keybindings", "identity-access", "policy",
    "members", "billing", "usage", "activity", "audit-log",
  ]);
});

it("keeps legacy Settings deep links pointing to their real panels", () => {
  for (const [legacy, canonical] of [
    ["models", "agent-config"],
    ["agent-presets", "instructions"],
    ["general", "general"],
  ] as const) {
    expect(normalizeSettingsSectionId(legacy)).toBe(canonical);
  }
});

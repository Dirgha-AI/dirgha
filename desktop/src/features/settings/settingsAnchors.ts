/**
 * Stable DOM anchors for settings cards and rows.
 *
 * Kept in a dependency-free module so search-index entries and the cards
 * themselves can share the same ids without an import cycle through the
 * section registry. Deep links use the same anchor strings.
 */
export const SETTINGS_ANCHORS = {
  permissions: "settings-permissions",
  language: "settings-language",
  appearance: "settings-appearance",
  savvy: "settings-savvy",
  service: "settings-service",
  updates: "settings-updates",
  diagnostics: "settings-diagnostics",
  contextMeter: "settings-context-meter",
  presets: "settings-presets",
  defaultPreset: "settings-default-preset",
  goalChecking: "settings-goal-checking",
  composer: "settings-composer",
  providers: "settings-providers",
  agentModel: "settings-agent-model",
  notifications: "settings-notifications",
  telemetry: "settings-telemetry",
} as const;

export type SettingsAnchorId =
  (typeof SETTINGS_ANCHORS)[keyof typeof SETTINGS_ANCHORS];

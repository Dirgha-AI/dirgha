/**
 * Desktop settings schema — the one declaration of every preference the
 * desktop shell keeps on this machine.
 *
 * Before this module each preference owned a storage key, a default and a
 * sanitizer in the file that happened to need it (appearance, composer,
 * transcript mode, agent polling, notifications, locale). Nothing tied those
 * four facts together, so a new value could land with a different default in
 * the UI and the reader, and a renamed key silently reset a user's choice.
 *
 * A row here is the whole contract: `key` (dotted, stable, never re-used),
 * `type`, `default`, `validate` (total — it never throws and always returns a
 * usable value), `section` (which Settings page renders it), plus the legacy
 * key it was previously stored under so `migrateLegacySettings` in `store.ts`
 * can carry existing installs forward.
 *
 * Scope: *preferences* — values a user changes in Settings, or values that
 * persist across launches. Ephemeral page state (drafts, disclosure, selected
 * file, repository filter) is not a preference and stays with its page.
 * Connection records and keys are not preferences either: they are credentials
 * and live in the config file behind the server, never in localStorage.
 *
 * Adding a preference is one row plus (if it needs a control) one renderer.
 * Removing one is deleting its row; `store.ts` drops unknown stored keys.
 */
import type { SettingsSectionId } from "../../features/settings/settingsSections";
import { sanitizeImportedTheme, type ImportedTheme } from "../importedTheme";
import {
  booleanValue,
  clampInteger,
  clockTime,
  freeText,
  oneOf,
  stringMap,
} from "./coerce";

export type DesktopSettingType =
  | "boolean"
  | "enum"
  | "number"
  | "text"
  | "json";

/** Where a preference was stored before the unified schema. */
export interface LegacySource {
  key: string;
  /**
   * Pull the value out of the old payload. Strings are passed through as-is
   * (the old `transcriptMode`/`locale` keys stored a bare string); objects are
   * parsed first, and a missing/foreign shape returns `undefined`.
   */
  pick: (payload: unknown) => unknown;
}

export interface DesktopSettingDeclaration {
  readonly key: string;
  readonly type: DesktopSettingType;
  /** The section of the Settings dialog that surfaces this preference. */
  readonly section: SettingsSectionId;
  /** English source of truth; the UI passes it as the i18n defaultValue. */
  readonly label: string;
  readonly description: string;
  readonly default: unknown;
  /** Total: any input becomes a usable value, including the default. */
  readonly validate: (value: unknown) => unknown;
  /** Allowed values for `enum` rows, in display order. */
  readonly values?: readonly string[];
  readonly legacy?: readonly LegacySource[];
}

/* ------------------------------------------------------------------ *
 * Validation helpers. Re-exported so a feature module coerces a single value
 * through the same rule the schema applies to storage; the implementations
 * live in `coerce.ts` so this file stays about the declarations.
 * ------------------------------------------------------------------ */

export {
  booleanValue,
  clampInteger,
  freeText,
  oneOf,
  stringMap,
};

/* ------------------------------------------------------------------ *
 * Value domains, shared with the modules that render them so a range is
 * never restated in two places.
 * ------------------------------------------------------------------ */

export const THEME_PREFERENCES = [
  "system",
  "light",
  "dark",
  "paper",
  "midnight",
  "sand",
  "sand-dark",
  "contrast",
  "imported",
] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

/** Theme names that shipped in earlier builds; translated, never re-listed. */
const LEGACY_THEME_NAMES: Record<string, ThemePreference> = {
  claude: "sand",
  "claude-dark": "sand-dark",
};

export const CONVERSATION_WIDTH_RANGE = {
  min: 40,
  max: 100,
  step: 5,
  unit: "%",
} as const;

export const FONT_SIZE_RANGE = {
  min: 11,
  max: 22,
  step: 1,
  unit: "px",
} as const;

export const DESKTOP_LOCALES = ["en", "zh-CN"] as const;
export type DesktopLocale = (typeof DESKTOP_LOCALES)[number];

export const BUSY_ENTER_BEHAVIORS = ["steer", "queue"] as const;
export type BusyEnterBehavior = (typeof BUSY_ENTER_BEHAVIORS)[number];

export const TRANSCRIPT_MODES = ["normal", "verbose", "summary"] as const;
export type TranscriptMode = (typeof TRANSCRIPT_MODES)[number];

/** Agent panel poll intervals in ms; `0` means off. */
export const AGENT_REFRESH_INTERVALS = [5_000, 15_000, 60_000, 0] as const;
export type AgentRefreshInterval = (typeof AGENT_REFRESH_INTERVALS)[number];

/* ------------------------------------------------------------------ *
 * The declarations.
 * ------------------------------------------------------------------ */

const appearanceLegacy = (
  key: string,
  field: string,
): readonly LegacySource[] => [
  {
    key,
    pick: (payload) =>
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>)[field]
        : undefined,
  },
];

export const DESKTOP_SETTINGS: readonly DesktopSettingDeclaration[] = [
  {
    key: "appearance.theme",
    type: "enum",
    section: "general",
    label: "Theme",
    description:
      "Follow the operating system or pin one palette. Every name past " +
      "System is a full token set in the stylesheet.",
    default: "system",
    values: THEME_PREFERENCES,
    validate: (value) =>
      oneOf(LEGACY_THEME_NAMES[String(value)] ?? value, THEME_PREFERENCES, "system"),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "theme"),
  },
  {
    key: "appearance.fontSize",
    type: "number",
    section: "general",
    label: "Font size",
    description: "Base interface text size in pixels; other sizes scale with it.",
    default: 14,
    validate: (value) =>
      clampInteger(value, FONT_SIZE_RANGE.min, FONT_SIZE_RANGE.max, 14),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "fontSize"),
  },
  {
    key: "appearance.conversationWidth",
    type: "number",
    section: "general",
    label: "Conversation width",
    description:
      "Percentage of the window the conversation column fills. The default " +
      "keeps lines short for readability.",
    default: 100,
    validate: (value) =>
      clampInteger(
        value,
        CONVERSATION_WIDTH_RANGE.min,
        CONVERSATION_WIDTH_RANGE.max,
        100,
      ),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "conversationWidth"),
  },
  {
    key: "appearance.fontFamily",
    type: "text",
    section: "general",
    label: "Preferred fonts",
    description: "Comma-separated families tried before the built-in stack.",
    default: "",
    validate: (value) => freeText(value),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "fontFamily"),
  },
  {
    key: "appearance.fontFamilyMono",
    type: "text",
    section: "general",
    label: "Preferred monospace fonts",
    description:
      "Comma-separated families tried before the built-in monospace stack, " +
      "for code, diffs and small labels.",
    default: "",
    validate: (value) => freeText(value),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "fontFamilyMono"),
  },
  {
    key: "appearance.importedTheme",
    type: "json",
    section: "general",
    label: "Imported theme",
    description: "Complete palette normalized from one local theme file.",
    default: null,
    validate: (value): ImportedTheme | null => sanitizeImportedTheme(value),
    legacy: appearanceLegacy("deepcode.desktop.appearance.v1", "importedTheme"),
  },
  {
    key: "locale",
    type: "enum",
    section: "general",
    label: "Interface language",
    description: "Language of the shell. English strings are the source of truth.",
    default: "en",
    values: DESKTOP_LOCALES,
    validate: (value) => oneOf(value, DESKTOP_LOCALES, "en"),
    legacy: [{ key: "deepcode.desktop.locale.v1", pick: (payload) => payload }],
  },
  {
    key: "composer.busyEnter",
    type: "enum",
    section: "sessions",
    label: "Enter behavior while busy",
    description:
      "What a plain Enter does while a Turn is running. Mod+Enter always " +
      "performs the other verb.",
    default: "steer",
    values: BUSY_ENTER_BEHAVIORS,
    validate: (value) => oneOf(value, BUSY_ENTER_BEHAVIORS, "steer"),
    legacy: [
      {
        key: "deepcode.desktop.composer.v1",
        pick: (payload) =>
          typeof payload === "object" && payload !== null
            ? (payload as Record<string, unknown>).busyEnter
            : undefined,
      },
    ],
  },
  {
    key: "transcript.mode",
    type: "enum",
    section: "sessions",
    label: "Transcript detail",
    description: "How much of each Turn the transcript renders.",
    default: "normal",
    values: TRANSCRIPT_MODES,
    validate: (value) => oneOf(value, TRANSCRIPT_MODES, "normal"),
    legacy: [{ key: "deepcode.desktop.transcriptMode", pick: (payload) => payload }],
  },
  {
    key: "agents.refreshInterval",
    type: "number",
    section: "agent-config",
    label: "Agent panel refresh",
    description:
      "How often the agent panel re-reads state while visible. Zero disables " +
      "polling; failures back off regardless.",
    default: 15_000,
    validate: (value) =>
      (AGENT_REFRESH_INTERVALS as readonly number[]).includes(Number(value))
        ? Number(value)
        : 15_000,
    legacy: [
      {
        key: "deepcode.desktop.agents.refresh.v1",
        pick: (payload) =>
          typeof payload === "object" && payload !== null
            ? (payload as Record<string, unknown>).intervalMs
            : undefined,
      },
    ],
  },
  {
    key: "notifications.approvals",
    type: "boolean",
    section: "notifications",
    label: "Approval requests",
    description: "A tool or action is waiting for this user's decision.",
    default: true,
    validate: (value) => booleanValue(value, true),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationField(payload, "approvals"),
      },
    ],
  },
  {
    key: "notifications.taskComplete",
    type: "boolean",
    section: "notifications",
    label: "Task completion",
    description: "An agent task finished and a summary is available.",
    default: true,
    validate: (value) => booleanValue(value, true),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationField(payload, "taskComplete"),
      },
    ],
  },
  {
    key: "notifications.errors",
    type: "boolean",
    section: "notifications",
    label: "Errors",
    description: "A run or connection failed and needs attention.",
    default: true,
    validate: (value) => booleanValue(value, true),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationField(payload, "errors"),
      },
    ],
  },
  {
    key: "notifications.sound",
    type: "boolean",
    section: "notifications",
    label: "Sound",
    description: "Play a sound with signals that allow it.",
    default: false,
    validate: (value) => booleanValue(value, false),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationField(payload, "sound"),
      },
    ],
  },
  {
    key: "notifications.quietHours.enabled",
    type: "boolean",
    section: "notifications",
    label: "Quiet hours",
    description:
      "Silence desktop alerts between the times below; the in-app list keeps them.",
    default: false,
    validate: (value) => booleanValue(value, false),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationQuietHoursField(payload, "enabled"),
      },
    ],
  },
  {
    key: "notifications.quietHours.start",
    type: "text",
    section: "notifications",
    label: "Quiet hours start",
    description: 'Local wall-clock "HH:MM" when quiet hours begin.',
    default: "22:00",
    validate: (value) => clockTime(value, "22:00"),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationQuietHoursField(payload, "start"),
      },
    ],
  },
  {
    key: "notifications.quietHours.end",
    type: "text",
    section: "notifications",
    label: "Quiet hours end",
    description: 'Local wall-clock "HH:MM" when quiet hours end.',
    default: "07:00",
    validate: (value) => clockTime(value, "07:00"),
    legacy: [
      {
        key: "dirgha.notificationPrefs.v1",
        pick: (payload) => notificationQuietHoursField(payload, "end"),
      },
    ],
  },
  {
    key: "keybindings.map",
    type: "json",
    section: "keybindings",
    label: "Keyboard shortcuts",
    description:
      "Command id to chord overrides. Only confirmed, non-reserved, " +
      "conflict-free chords are written here; `keybindings.ts` re-checks " +
      "every entry on read.",
    default: {},
    validate: (value) => stringMap(value),
  },
];

function notificationField(payload: unknown, field: string): unknown {
  return typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)[field]
    : undefined;
}

function notificationQuietHoursField(payload: unknown, field: string): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const quietHours = (payload as Record<string, unknown>).quietHours;
  if (typeof quietHours !== "object" || quietHours === null) return undefined;
  return (quietHours as Record<string, unknown>)[field];
}

const BY_KEY = new Map(DESKTOP_SETTINGS.map((setting) => [setting.key, setting]));

export function settingDeclaration(
  key: string,
): DesktopSettingDeclaration {
  const declaration = BY_KEY.get(key);
  if (!declaration) {
    // A typo in a feature module is a programming error, not user input.
    throw new Error(`Unknown desktop setting: ${key}`);
  }
  return declaration;
}

export function settingsForSection(
  section: SettingsSectionId,
): readonly DesktopSettingDeclaration[] {
  return DESKTOP_SETTINGS.filter((setting) => setting.section === section);
}

/** The declared default, run through its own validator. */
export function settingDefault<T = unknown>(key: string): T {
  const declaration = settingDeclaration(key);
  return declaration.validate(declaration.default) as T;
}

/** True when `key` is declared. Callers that accept external input use this. */
export function isDesktopSettingKey(key: string): boolean {
  return BY_KEY.has(key);
}

/**
 * Cross-section Settings search index and section deep links.
 *
 * The index covers every Settings section plus the cards and rows inside
 * them: labels, descriptions, human keywords, and the underlying setting
 * keys. Results are grouped by section and ranked so an exact title match
 * (for example "Savvy" or "Policy") lands first. Unavailable sections stay
 * in the index and resolve to their honest placeholder page — search never
 * invents a working page for a section that is not backed yet.
 */

import type { SettingsGroupId, SettingsSectionId } from "./settingsSections";
import { SETTINGS_SECTIONS } from "./settingsSections";
import { SETTINGS_ANCHORS } from "./settingsAnchors";

export interface SettingsSearchEntry {
  id: string;
  sectionId: SettingsSectionId;
  /** i18n key for the display title; `title` is the English default. */
  titleKey?: string;
  title: string;
  description: string;
  keywords: readonly string[];
  keys: readonly string[];
  /** DOM id to scroll to and focus after navigating; absent means section top. */
  anchor?: string;
}

interface SectionSearchMeta {
  description: string;
  keywords: readonly string[];
  keys: readonly string[];
}

const SECTION_SEARCH_META: Record<SettingsSectionId, SectionSearchMeta> = {
  instructions: {
    description:
      "Agent prompt defaults, the context meter, and reusable presets.",
    keywords: [
      "instructions",
      "prompt",
      "system prompt",
      "context",
      "context meter",
      "context window",
      "presets",
      "agent presets",
    ],
    keys: ["agents.presets", "agents.defaults.model"],
  },
  skills: {
    description: "Reusable capabilities a Session can invoke.",
    keywords: ["skills", "capabilities", "authoring", "create skill", "skill"],
    keys: ["skills"],
  },
  plugins: {
    description: "Installed plugins, extensions, and their diagnostics.",
    keywords: [
      "plugins",
      "plugin",
      "extensions",
      "mcp",
      "integrations",
      "catalog",
    ],
    keys: ["plugins"],
  },
  sessions: {
    description:
      "Defaults for new Sessions: starting preset, goal completion checks, and Enter behavior.",
    keywords: [
      "sessions",
      "session",
      "defaults",
      "new session",
      "enter",
      "composer",
      "goal",
      "goal checking",
    ],
    keys: ["agents.defaultPreset", "goals.checking", "composer.enterBehavior"],
  },
  "git-prs": {
    description:
      "The open Session's Git workspace: branch, working-tree changes and pull requests; a Session is needed to read them.",
    keywords: [
      "git",
      "pull request",
      "pull requests",
      "pr",
      "prs",
      "commits",
      "branch",
      "branches",
      "working tree",
      "changed files",
      "checkout",
      "review changes",
    ],
    keys: ["git"],
  },
  repositories: {
    description:
      "The open project, its path, settings scope, and trust state.",
    keywords: [
      "repositories",
      "repository",
      "repo",
      "project",
      "workspace",
      "trust",
      "folder",
      "path",
    ],
    keys: ["project", "trustState"],
  },
  "agent-config": {
    description:
      "Provider connections, model catalog, default Agent model, and reasoning effort.",
    keywords: [
      "agent config",
      "models",
      "model",
      "providers",
      "provider",
      "ai providers",
      "connections",
      "api key",
      "openrouter",
      "ollama",
      "byok",
      "reasoning effort",
      "max tokens",
      "planning model",
    ],
    keys: [
      "providers",
      "models",
      "agents.defaults.model",
      "agents.defaults.maxTokens",
    ],
  },
  general: {
    description:
      "Machine-local defaults: Session access, language, appearance, Dirgha Computer Use, background service, updates, and diagnostics.",
    keywords: [
      "general",
      "settings",
      "machine-local",
      "safety",
      "preferences",
    ],
    keys: ["security.accessPreset", "locale", "theme"],
  },
  notifications: {
    description:
      "Machine-local notification preferences for approvals, task completion, errors, and sound.",
    keywords: [
      "notifications",
      "notification",
      "alerts",
      "approval requests",
      "task completion",
      "errors",
      "sound",
    ],
    keys: ["dirgha.notificationPrefs.v1"],
  },
  keybindings: {
    description:
      "Keyboard shortcuts for navigation, Sessions, and view commands; change, reset, or clear each chord.",
    keywords: [
      "keybindings",
      "keyboard shortcuts",
      "shortcuts",
      "hotkeys",
      "chords",
      "commands",
      "command palette",
      "key map",
      "keymap",
      "conflicts",
    ],
    keys: ["keybindings.map"],
  },
  "identity-access": {
    description:
      "Account, workspace membership and single sign-on state read through the control-plane connection.",
    keywords: [
      "identity",
      "access",
      "sign in",
      "sign-in",
      "login",
      "sso",
      "oidc",
      "auth",
      "single sign-on",
    ],
    keys: ["identity"],
  },
  policy: {
    description:
      "Not configured in Settings; the Enterprise workspace reads policy manifests from the control plane.",
    keywords: [
      "policy",
      "policies",
      "governance",
      "guardrails",
      "rules",
      "lokahi",
      "organization policy",
    ],
    keys: ["security.accessPreset", "policy"],
  },
  members: {
    description:
      "Not managed in Settings; the Enterprise workspace lists members and invitations.",
    keywords: ["members", "member", "users", "team", "invitations", "roles"],
    keys: ["members"],
  },
  billing: {
    description:
      "Not managed in Settings; the Enterprise workspace shows plan, seats and invoices.",
    keywords: [
      "billing",
      "subscription",
      "plan",
      "invoices",
      "payment",
      "credits",
    ],
    keys: ["billing"],
  },
  usage: {
    description: "Configured models, context windows, and token quota usage.",
    keywords: [
      "usage",
      "quota",
      "tokens",
      "context window",
      "limits",
      "budget",
      "cost",
    ],
    keys: ["usage"],
  },
  activity: {
    description:
      "Not configured in Settings; the Enterprise workspace lists recent runs and exports them.",
    keywords: ["activity", "events", "timeline", "history", "reporting"],
    keys: ["activity"],
  },
  "audit-log": {
    description:
      "Not configured in Settings; the Enterprise workspace searches and exports audit traces.",
    keywords: [
      "audit",
      "audit log",
      "logs",
      "export",
      "receipts",
      "compliance",
      "history",
    ],
    keys: ["auditLog"],
  },
};

const CARD_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  {
    id: "general.permissions",
    sectionId: "general",
    titleKey: "settings.permissions.title",
    title: "Permissions",
    description:
      "Default Session access preset, workspace sandbox, and approval guards.",
    keywords: [
      "permissions",
      "permission",
      "access",
      "session access",
      "sandbox",
      "approval",
      "ask",
      "read only",
      "full access",
      "security",
      "guard",
    ],
    keys: [
      "security.accessPreset",
      "security.permissionMode",
      "security.approvalPolicy",
      "security.commandSandbox",
      "security.filesystemScope",
    ],
    anchor: SETTINGS_ANCHORS.permissions,
  },
  {
    id: "general.language",
    sectionId: "general",
    titleKey: "settings.language.title",
    title: "Language",
    description:
      "Interface language; applies immediately and is stored on this machine.",
    keywords: [
      "language",
      "locale",
      "interface language",
      "english",
      "chinese",
      "简体中文",
    ],
    keys: ["locale", "deepcode.desktop.locale.v1"],
    anchor: SETTINGS_ANCHORS.language,
  },
  {
    id: "general.appearance",
    sectionId: "general",
    titleKey: "settings.appearance.title",
    title: "Appearance",
    description:
      "Theme, light/dark/system mode, typography, conversation width, and imported themes.",
    keywords: [
      "appearance",
      "theme",
      "themes",
      "dark",
      "light",
      "system",
      "paper",
      "midnight",
      "sand",
      "contrast",
      "palette",
      "font",
      "font size",
      "typography",
      "conversation width",
      "imported theme",
    ],
    keys: [
      "theme",
      "appearance.theme",
      "appearance.fontSize",
      "appearance.fontFamily",
      "appearance.fontFamilyMono",
      "appearance.conversationWidth",
    ],
    anchor: SETTINGS_ANCHORS.appearance,
  },
  {
    id: "general.savvy",
    sectionId: "general",
    titleKey: "settings.savvy.title",
    title: "Dirgha Computer Use (Savvy)",
    description:
      "Optional computer-use safety layer opt-in, off by default and managed through the CLI.",
    keywords: [
      "savvy",
      "computer use",
      "computer-use",
      "safety",
      "opt in",
      "opt-in",
      "experimental",
      "observe",
      "plan",
      "gate",
      "act",
      "receipt",
      "voice",
      "mcp",
      "guardrails",
    ],
    keys: ["savvy.enabled", "dirgha.savvy.enabled", "dirgha.savvy"],
    anchor: SETTINGS_ANCHORS.savvy,
  },
  {
    id: "general.service",
    sectionId: "general",
    titleKey: "service.title",
    title: "Background service",
    description: "Shared background service activity and stop control.",
    keywords: [
      "background service",
      "daemon",
      "app server",
      "service",
      "stop service",
      "tasks",
    ],
    keys: ["service"],
    anchor: SETTINGS_ANCHORS.service,
  },
  {
    id: "general.updates",
    sectionId: "general",
    titleKey: "settings.updates.title",
    title: "Application updates",
    description: "Check for and install signed Dirgha updates.",
    keywords: [
      "updates",
      "update",
      "upgrade",
      "version",
      "release channel",
      "service updates",
    ],
    keys: ["updates"],
    anchor: SETTINGS_ANCHORS.updates,
  },
  {
    id: "general.diagnostics",
    sectionId: "general",
    titleKey: "settings.diagnostics.title",
    title: "Diagnostics",
    description:
      "Run local checks and export a sanitized diagnostics report.",
    keywords: [
      "diagnostics",
      "export report",
      "run checks",
      "troubleshooting",
      "logs",
      "report",
    ],
    keys: ["diagnostics"],
    anchor: SETTINGS_ANCHORS.diagnostics,
  },
  {
    id: "instructions.context-meter",
    sectionId: "instructions",
    titleKey: "settings.contextMeter.title",
    title: "Context meter",
    description:
      "Share of the default model's context window used by max output tokens.",
    keywords: [
      "context meter",
      "context window",
      "tokens",
      "default model",
      "max output",
    ],
    keys: ["agents.defaults.model", "agents.defaults.maxTokens", "contextWindow"],
    anchor: SETTINGS_ANCHORS.contextMeter,
  },
  {
    id: "instructions.presets",
    sectionId: "instructions",
    titleKey: "settings.presets.title",
    title: "Agent presets",
    description:
      "Presets bundling a system prompt and tool policy for Sessions.",
    keywords: [
      "presets",
      "agent presets",
      "prompt",
      "system prompt",
      "tool policy",
    ],
    keys: ["agents.presets", "presets"],
    anchor: SETTINGS_ANCHORS.presets,
  },
  {
    id: "sessions.default-preset",
    sectionId: "sessions",
    titleKey: "settings.preset.title",
    title: "Agent preset",
    description: "Default preset for new Sessions.",
    keywords: [
      "default preset",
      "agent preset",
      "new session",
      "starting preset",
    ],
    keys: ["agents.defaultPreset"],
    anchor: SETTINGS_ANCHORS.defaultPreset,
  },
  {
    id: "sessions.goal-checking",
    sectionId: "sessions",
    titleKey: "settings.goalChecking.title",
    title: "Goal completion checks",
    description: "What must happen before a Goal is recorded complete.",
    keywords: [
      "goal",
      "goal checking",
      "goal completion",
      "completion",
      "verification",
    ],
    keys: ["goals.checking"],
    anchor: SETTINGS_ANCHORS.goalChecking,
  },
  {
    id: "sessions.composer",
    sectionId: "sessions",
    titleKey: "settings.composer.title",
    title: "Enter behavior while busy",
    description: "What Enter does while a Turn is running.",
    keywords: ["enter", "composer", "busy", "queue", "steer", "turn"],
    keys: ["composer.enterBehavior"],
    anchor: SETTINGS_ANCHORS.composer,
  },
  {
    id: "agent-config.providers",
    sectionId: "agent-config",
    titleKey: "settings.connections.title",
    title: "AI providers",
    description:
      "Provider connections, API keys, protocol settings, and model lists.",
    keywords: [
      "providers",
      "provider",
      "ai providers",
      "connections",
      "api key",
      "openrouter",
      "ollama",
      "byok",
      "models",
      "model list",
    ],
    keys: ["providers", "models"],
    anchor: SETTINGS_ANCHORS.providers,
  },
  {
    id: "agent-config.agent-model",
    sectionId: "agent-config",
    titleKey: "settings.agentModel.title",
    title: "Agent model",
    description:
      "Default Agent model, max output tokens, planning model, and reasoning effort.",
    keywords: [
      "model",
      "models",
      "agent model",
      "default model",
      "max tokens",
      "max output tokens",
      "reasoning effort",
      "planning model",
      "planning",
    ],
    keys: [
      "agents.defaults.model",
      "agents.defaults.maxTokens",
      "agents.defaults.planningModel",
      "agents.defaults.reasoningEffort",
    ],
    anchor: SETTINGS_ANCHORS.agentModel,
  },
  {
    id: "notifications.preferences",
    sectionId: "notifications",
    titleKey: "settings.notifications.title",
    title: "Notifications",
    description:
      "Approval requests, task completion, errors, and sound preferences.",
    keywords: [
      "notifications",
      "notification",
      "approval requests",
      "task completion",
      "errors",
      "sound",
      "alerts",
    ],
    keys: ["dirgha.notificationPrefs.v1"],
    anchor: SETTINGS_ANCHORS.notifications,
  },
];

function sectionEntries(): SettingsSearchEntry[] {
  return SETTINGS_SECTIONS.map((section) => {
    const meta = SECTION_SEARCH_META[section.id];
    return {
      id: `section.${section.id}`,
      sectionId: section.id,
      titleKey: section.labelKey,
      title: section.label,
      description: meta.description,
      keywords: meta.keywords,
      keys: meta.keys,
    };
  });
}

/** Full search index: one entry per section plus card-level entries. */
export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  ...sectionEntries(),
  ...CARD_SEARCH_ENTRIES,
];

export interface SettingsSearchResult {
  entry: SettingsSearchEntry;
  score: number;
}

export interface SettingsSearchGroup {
  sectionId: SettingsSectionId;
  sectionLabelKey: string;
  sectionLabel: string;
  groupId: SettingsGroupId;
  availability: "available" | "unavailable";
  results: SettingsSearchResult[];
}

interface SearchableEntry {
  entry: SettingsSearchEntry;
  sectionLabel: string;
  sectionLabelKey: string;
  groupId: SettingsGroupId;
  availability: "available" | "unavailable";
  title: string;
  description: string;
  keywords: readonly string[];
  keys: readonly string[];
  sectionKeywords: readonly string[];
}

const SEARCHABLE: readonly SearchableEntry[] = SETTINGS_SEARCH_ENTRIES.map(
  (entry) => {
    const section =
      SETTINGS_SECTIONS.find((candidate) => candidate.id === entry.sectionId) ??
      SETTINGS_SECTIONS[0];
    const meta = SECTION_SEARCH_META[entry.sectionId];
    return {
      entry,
      sectionLabel: section.label,
      sectionLabelKey: section.labelKey,
      groupId: section.group,
      availability: section.availability,
      title: entry.title.toLowerCase(),
      description: entry.description.toLowerCase(),
      keywords: entry.keywords.map((keyword) => keyword.toLowerCase()),
      keys: entry.keys.map((key) => key.toLowerCase()),
      sectionKeywords: meta.keywords.map((keyword) => keyword.toLowerCase()),
    };
  },
);

function tokenScore(token: string, candidate: SearchableEntry): number {
  let best = 0;
  if (candidate.title === token) best = Math.max(best, 120);
  else if (candidate.title.startsWith(token)) best = Math.max(best, 90);
  else if (candidate.title.includes(token)) best = Math.max(best, 60);

  if (candidate.keywords.some((keyword) => keyword === token)) {
    best = Math.max(best, 70);
  } else if (candidate.keywords.some((keyword) => keyword.includes(token))) {
    best = Math.max(best, 40);
  }

  if (candidate.keys.some((key) => key === token || key.includes(token))) {
    best = Math.max(best, 50);
  }
  if (candidate.description.includes(token)) best = Math.max(best, 20);
  if (candidate.sectionLabel.toLowerCase().includes(token)) {
    best = Math.max(best, 30);
  }
  if (candidate.sectionKeywords.some((keyword) => keyword.includes(token))) {
    best = Math.max(best, 15);
  }
  return best;
}

/**
 * Search settings across every section. Blank queries return no groups;
 * multi-word queries require every token to match somewhere on the entry.
 */
export function searchSettings(query: string): SettingsSearchGroup[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/).filter(Boolean);

  const matched: Array<{
    candidate: SearchableEntry;
    score: number;
    order: number;
  }> = [];

  SEARCHABLE.forEach((candidate, order) => {
    let score = 0;
    for (const token of tokens) {
      const value = tokenScore(token, candidate);
      if (value === 0) return;
      score += value;
    }
    if (candidate.title.includes(normalized)) score += 30;
    if (candidate.keywords.some((keyword) => keyword.includes(normalized))) {
      score += 15;
    }
    if (candidate.keys.some((key) => key.includes(normalized))) score += 15;
    matched.push({ candidate, score, order });
  });

  const groups = new Map<SettingsSectionId, SettingsSearchGroup>();
  for (const { candidate, score, order } of matched.sort(
    (left, right) =>
      right.score - left.score || left.order - right.order,
  )) {
    const existing = groups.get(candidate.entry.sectionId);
    const result: SettingsSearchResult = {
      entry: candidate.entry,
      score,
    };
    if (existing) {
      existing.results.push(result);
    } else {
      groups.set(candidate.entry.sectionId, {
        sectionId: candidate.entry.sectionId,
        sectionLabelKey: candidate.sectionLabelKey,
        sectionLabel: candidate.sectionLabel,
        groupId: candidate.groupId,
        availability: candidate.availability,
        results: [result],
      });
    }
  }

  // Groups are inserted in descending top-score order, so the best matching
  // section (for example Policy for "policy") appears first while results
  // stay grouped under their section.
  return [...groups.values()];
}

export function findSettingsSearchEntryByAnchor(
  anchor: string | null | undefined,
): SettingsSearchEntry | null {
  if (!anchor) return null;
  return (
    SETTINGS_SEARCH_ENTRIES.find((entry) => entry.anchor === anchor) ?? null
  );
}

export const SETTINGS_DEEP_LINK_PREFIX = "#settings/";

/** Build a copyable hash deep link to a section (and optional card anchor). */
export function settingsDeepLink(
  sectionId: SettingsSectionId,
  anchor?: string | null,
): string {
  const base = `${SETTINGS_DEEP_LINK_PREFIX}${sectionId}`;
  return anchor ? `${base}/${encodeURIComponent(anchor)}` : base;
}

export interface ParsedSettingsDeepLink {
  sectionId: SettingsSectionId;
  anchor: string | null;
}

/**
 * Parse `#settings/<section>[/<anchor>]`. Legacy section ids normalize to
 * their current section. Any other hash returns null so the caller keeps
 * its normal landing behavior.
 */
export function parseSettingsDeepLink(
  hash: string | null | undefined,
): ParsedSettingsDeepLink | null {
  if (!hash || !hash.startsWith(SETTINGS_DEEP_LINK_PREFIX)) return null;
  const rest = hash.slice(SETTINGS_DEEP_LINK_PREFIX.length);
  const [rawSection, rawAnchor] = rest.split("/");
  if (!rawSection) return null;
  const normalized = rawSection.trim();
  if (!normalized) return null;
  const sectionId = SETTINGS_SECTIONS.some(
    (section) => section.id === normalized,
  )
    ? (normalized as SettingsSectionId)
    : normalizeLegacySectionId(normalized);
  if (!sectionId) return null;
  let anchor: string | null = null;
  if (rawAnchor) {
    try {
      anchor = decodeURIComponent(rawAnchor) || null;
    } catch {
      anchor = rawAnchor || null;
    }
  }
  return { sectionId, anchor };
}

function normalizeLegacySectionId(value: string): SettingsSectionId | null {
  if (value === "models") return "agent-config";
  if (value === "agent-presets") return "instructions";
  return null;
}

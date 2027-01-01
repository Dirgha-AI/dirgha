/**
 * Settings section metadata — labels, grouping, rail order and availability,
 * with no section component attached.
 *
 * The palette (`src/features/navigation/commands.ts`) needs only this level of
 * detail to build its settings rows. Keeping it in a module that imports no
 * section component means the command registry never pulls the Settings pages
 * into the eager startup chunk; `settingsSections.tsx` attaches the actual
 * components, and that module is reached only through the lazy
 * `SettingsDialog` chunk. One source of truth: `SETTINGS_SECTIONS` is built
 * from this list, never re-declared.
 *
 * T-238 maps Capy's flat list onto Dirgha's three-group IA:
 *   Agent        — Models & providers, Instructions, Skills, Plugins, Sessions, Git & PRs
 *   Review       — Repositories
 *   Organization — General, Identity & access, Policy, Members, Billing,
 *                  Usage, Activity, Audit log
 * Plugins is Capy-specific and stays under Agent so the working settings
 * embedding is not lost. Every section is backed by a real page
 * (`availability: "available"`); a page whose data needs a control plane, an
 * open Session, or a GitHub remote states that plainly when it is missing,
 * rather than showing an empty list that could be mistaken for real data. The pre-T-238 ids "models" and "agent-presets" keep
 * working through `normalizeSettingsSectionId` so existing deep links land on
 * the same pages under their new names.
 */

export type SettingsSectionId =
  | "instructions"
  | "skills"
  | "plugins"
  | "sessions"
  | "git-prs"
  | "repositories"
  | "agent-config"
  | "general"
  | "identity-access"
  | "policy"
  | "members"
  | "billing"
  | "usage"
  | "activity"
  | "audit-log"
  | "notifications"
  | "keybindings";

export type SettingsGroupId = "agent" | "review" | "organization";

export interface SettingsGroup {
  id: SettingsGroupId;
  /** i18n key; `label` is the English source of truth (the defaultValue). */
  labelKey: string;
  label: string;
}

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  { id: "agent", labelKey: "settings.group.agent", label: "Agent" },
  { id: "review", labelKey: "settings.group.review", label: "Review" },
  {
    id: "organization",
    labelKey: "settings.group.organization",
    label: "Organization",
  },
];

/** The section Settings lands on when opened without a target section. */
export const DEFAULT_SETTINGS_SECTION_ID: SettingsSectionId = "general";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  group: SettingsGroupId;
  order: number;
  /** i18n key; `label` is the English source of truth (the defaultValue). */
  labelKey: string;
  label: string;
  /**
   * "available" sections render their real page; "unavailable" sections
   * have no backing feature yet and render only the honest placeholder.
   */
  availability: "available" | "unavailable";
}

const SECTION_META: readonly SettingsSectionMeta[] = [
  {
    id: "agent-config",
    group: "agent",
    order: 0,
    labelKey: "settings.section.agentConfig",
    label: "Models & providers",
    availability: "available",
  },
  {
    id: "instructions",
    group: "agent",
    order: 5,
    labelKey: "settings.section.instructions",
    label: "Instructions",
    availability: "available",
  },
  {
    id: "skills",
    group: "agent",
    order: 10,
    labelKey: "settings.section.skills",
    label: "Skills",
    availability: "available",
  },
  {
    id: "plugins",
    group: "agent",
    order: 15,
    labelKey: "settings.section.plugins",
    label: "Plugins",
    availability: "available",
  },
  {
    id: "sessions",
    group: "agent",
    order: 20,
    labelKey: "settings.section.sessions",
    label: "Sessions",
    availability: "available",
  },
  {
    id: "git-prs",
    group: "agent",
    order: 30,
    labelKey: "settings.section.gitPrs",
    label: "Git & PRs",
    availability: "available",
  },
  {
    id: "repositories",
    group: "review",
    order: 40,
    labelKey: "settings.section.repositories",
    label: "Repositories",
    availability: "available",
  },
  {
    id: "general",
    group: "organization",
    order: 60,
    labelKey: "settings.section.general",
    label: "General",
    availability: "available",
  },
  {
    id: "notifications",
    group: "organization",
    order: 65,
    labelKey: "settings.section.notifications",
    label: "Notifications",
    availability: "available",
  },
  {
    id: "keybindings",
    group: "organization",
    order: 66,
    labelKey: "settings.section.keybindings",
    label: "Keyboard shortcuts",
    availability: "available",
  },
  {
    id: "identity-access",
    group: "organization",
    order: 70,
    labelKey: "settings.section.identityAccess",
    label: "Identity & access",
    availability: "available",
  },
  {
    id: "policy",
    group: "organization",
    order: 80,
    labelKey: "settings.section.policy",
    label: "Policy",
    availability: "available",
  },
  {
    id: "members",
    group: "organization",
    order: 90,
    labelKey: "settings.section.members",
    label: "Members",
    availability: "available",
  },
  {
    id: "billing",
    group: "organization",
    order: 100,
    labelKey: "settings.section.billing",
    label: "Billing",
    availability: "available",
  },
  {
    id: "usage",
    group: "organization",
    order: 110,
    labelKey: "settings.section.usage",
    label: "Usage",
    availability: "available",
  },
  {
    id: "activity",
    group: "organization",
    order: 120,
    labelKey: "settings.section.activity",
    label: "Activity",
    availability: "available",
  },
  {
    id: "audit-log",
    group: "organization",
    order: 130,
    labelKey: "settings.section.auditLog",
    label: "Audit log",
    availability: "available",
  },
];

/** Every section's metadata, in rail order. Components live in settingsSections.tsx. */
export const SETTINGS_SECTION_META: readonly SettingsSectionMeta[] = [
  ...SECTION_META,
].sort((left, right) => left.order - right.order);

const LEGACY_SECTION_IDS: Record<string, SettingsSectionId> = {
  // Pre-T-238 ids, still accepted so older deep links keep landing right.
  models: "agent-config",
  "agent-presets": "instructions",
};

/**
 * Resolve a section id — current or legacy — to a current one. Unknown
 * values fall back to the default landing section instead of stranding
 * the dialog on a section that does not exist.
 */
export function normalizeSettingsSectionId(
  sectionId: string | undefined,
): SettingsSectionId {
  if (!sectionId) return DEFAULT_SETTINGS_SECTION_ID;
  const legacy = LEGACY_SECTION_IDS[sectionId];
  if (legacy) return legacy;
  return SETTINGS_SECTION_META.some((section) => section.id === sectionId)
    ? (sectionId as SettingsSectionId)
    : DEFAULT_SETTINGS_SECTION_ID;
}

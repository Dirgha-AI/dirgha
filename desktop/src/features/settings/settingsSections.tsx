/**
 * Settings section registry — the dialog shell renders whatever is listed
 * here and owns no section knowledge of its own (the dsh composition rule,
 * sized for a single desktop app: an array, not a plugin slot system).
 * Adding a section is one entry + one component; the shell never changes.
 *
 * T-238 maps Capy's flat list onto Dirgha's three-group IA:
 *   Agent        — Instructions, Skills, Plugins, Sessions, Git & PRs
 *   Review       — Repositories, Agent config
 *   Organization — General, Identity & access, Policy, Members, Billing,
 *                  Usage, Activity, Audit log
 * Plugins is Capy-specific and stays under Agent so the working settings
 * embedding is not lost. Every section is either backed by a real page
 * (`availability: "available"`) or renders the honest unavailable state
 * from `UnavailableSection` — never a dead button. The pre-T-238 ids
 * "models" and "agent-presets" keep working through
 * `normalizeSettingsSectionId` so existing deep links land on the same
 * pages under their new names.
 */

import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  Bell,
  Bot,
  CreditCard,
  Folder,
  Gauge,
  GitBranch,
  History,
  Keyboard,
  KeyRound,
  ListChecks,
  Puzzle,
  ScrollText,
  Settings as SettingsIcon,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from "lucide-react";

import type {
  ConfigScope,
  JsonObject,
  Project,
  SettingsSnapshot,
  SkillInfo,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { GeneralSection } from "./sections/GeneralSection";
import { InstructionsSection } from "./sections/InstructionsSection";
import { ModelsSection } from "./sections/ModelsSection";
import { PluginsSection } from "./sections/PluginsSection";
import { RepositoriesSection } from "./sections/RepositoriesSection";
import { SessionsSection } from "./sections/SessionsSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { KeybindingsSection } from "./sections/KeybindingsSection";
import { SkillsSection } from "./sections/SkillsSection";
import { unavailableSettingsSection } from "./sections/UnavailableSection";
import { UsageSection } from "./sections/UsageSection";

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

/** Everything a section may need; each uses the subset it cares about. */
export interface SettingsSectionProps {
  runtime: ClientRuntime;
  project: Project | null;
  settings: SettingsSnapshot | null;
  busy: boolean;
  /** The dialog-level "write changes to" choice, already trust-checked. */
  scope: ConfigScope;
  /**
   * Starts a Session that authors a Skill (Sessions → composer intent).
   * Optional because isolated hosts (tests, embeds) may not provide it;
   * SkillsPage disables its create action rather than faking one.
   */
  onCreateSkill?(skill: SkillInfo): Promise<void>;
  onRefresh(): Promise<void>;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
}

export interface SettingsSection {
  id: SettingsSectionId;
  group: SettingsGroupId;
  order: number;
  /** i18n key; `label` is the English source of truth (the defaultValue). */
  labelKey: string;
  label: string;
  icon: LucideIcon;
  component: ComponentType<SettingsSectionProps>;
  /**
   * "available" sections render their real page; "unavailable" sections
   * have no backing feature yet and render only the honest placeholder.
   */
  availability: "available" | "unavailable";
}

const gitPrsUnavailable = unavailableSettingsSection(
  "settings.section.gitPrs",
  "Git & PRs",
  "settings.unavailable.gitPrs",
  "Git and pull-request settings are not connected to Desktop yet. Repository changes are reviewed in the workspace inspector, not from Settings.",
);
const identityUnavailable = unavailableSettingsSection(
  "settings.section.identityAccess",
  "Identity & access",
  "settings.unavailable.identityAccess",
  "Sign-in, single sign-on, and identity-provider settings are not available in Desktop settings yet.",
);
const policyUnavailable = unavailableSettingsSection(
  "settings.section.policy",
  "Policy",
  "settings.unavailable.policy",
  "Organization policy is managed outside Desktop settings and is not available here yet. The default Session access preset remains in General.",
);
const membersUnavailable = unavailableSettingsSection(
  "settings.section.members",
  "Members",
  "settings.unavailable.members",
  "Member management is not available in Desktop settings yet.",
);
const billingUnavailable = unavailableSettingsSection(
  "settings.section.billing",
  "Billing",
  "settings.unavailable.billing",
  "Billing and subscription management is not available in Desktop settings yet.",
);
const activityUnavailable = unavailableSettingsSection(
  "settings.section.activity",
  "Activity",
  "settings.unavailable.activity",
  "Organization activity reporting is not available in Desktop settings yet.",
);
const auditUnavailable = unavailableSettingsSection(
  "settings.section.auditLog",
  "Audit log",
  "settings.unavailable.auditLog",
  "Audit log review and export is not available in Desktop settings yet. Local diagnostics remain in General.",
);

const SECTIONS: readonly SettingsSection[] = [
  {
    id: "instructions",
    group: "agent",
    order: 0,
    labelKey: "settings.section.instructions",
    label: "Instructions",
    icon: ScrollText,
    component: InstructionsSection,
    availability: "available",
  },
  {
    id: "skills",
    group: "agent",
    order: 10,
    labelKey: "settings.section.skills",
    label: "Skills",
    icon: Puzzle,
    component: SkillsSection,
    availability: "available",
  },
  {
    id: "plugins",
    group: "agent",
    order: 15,
    labelKey: "settings.section.plugins",
    label: "Plugins",
    icon: SlidersHorizontal,
    component: PluginsSection,
    availability: "available",
  },
  {
    id: "sessions",
    group: "agent",
    order: 20,
    labelKey: "settings.section.sessions",
    label: "Sessions",
    icon: History,
    component: SessionsSection,
    availability: "available",
  },
  {
    id: "git-prs",
    group: "agent",
    order: 30,
    labelKey: "settings.section.gitPrs",
    label: "Git & PRs",
    icon: GitBranch,
    component: gitPrsUnavailable,
    availability: "unavailable",
  },
  {
    id: "repositories",
    group: "review",
    order: 40,
    labelKey: "settings.section.repositories",
    label: "Repositories",
    icon: Folder,
    component: RepositoriesSection,
    availability: "available",
  },
  {
    id: "agent-config",
    group: "review",
    order: 50,
    labelKey: "settings.section.agentConfig",
    label: "Agent config",
    icon: Bot,
    component: ModelsSection,
    availability: "available",
  },
  {
    id: "general",
    group: "organization",
    order: 60,
    labelKey: "settings.section.general",
    label: "General",
    icon: SettingsIcon,
    component: GeneralSection,
    availability: "available",
  },
  {
    id: "notifications",
    group: "organization",
    order: 65,
    labelKey: "settings.section.notifications",
    label: "Notifications",
    icon: Bell,
    component: NotificationsSection,
    availability: "available",
  },
  {
    id: "keybindings",
    group: "organization",
    order: 66,
    labelKey: "settings.section.keybindings",
    label: "Keyboard shortcuts",
    icon: Keyboard,
    component: KeybindingsSection,
    availability: "available",
  },
  {
    id: "identity-access",
    group: "organization",
    order: 70,
    labelKey: "settings.section.identityAccess",
    label: "Identity & access",
    icon: KeyRound,
    component: identityUnavailable,
    availability: "unavailable",
  },
  {
    id: "policy",
    group: "organization",
    order: 80,
    labelKey: "settings.section.policy",
    label: "Policy",
    icon: ShieldCheck,
    component: policyUnavailable,
    availability: "unavailable",
  },
  {
    id: "members",
    group: "organization",
    order: 90,
    labelKey: "settings.section.members",
    label: "Members",
    icon: Users,
    component: membersUnavailable,
    availability: "unavailable",
  },
  {
    id: "billing",
    group: "organization",
    order: 100,
    labelKey: "settings.section.billing",
    label: "Billing",
    icon: CreditCard,
    component: billingUnavailable,
    availability: "unavailable",
  },
  {
    id: "usage",
    group: "organization",
    order: 110,
    labelKey: "settings.section.usage",
    label: "Usage",
    icon: Gauge,
    component: UsageSection,
    availability: "available",
  },
  {
    id: "activity",
    group: "organization",
    order: 120,
    labelKey: "settings.section.activity",
    label: "Activity",
    icon: Activity,
    component: activityUnavailable,
    availability: "unavailable",
  },
  {
    id: "audit-log",
    group: "organization",
    order: 130,
    labelKey: "settings.section.auditLog",
    label: "Audit log",
    icon: ListChecks,
    component: auditUnavailable,
    availability: "unavailable",
  },
];

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [...SECTIONS].sort(
  (left, right) => left.order - right.order,
);

/** Sections of one group, in rail order. */
export function settingsSectionsForGroup(
  group: SettingsGroupId,
): readonly SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) => section.group === group);
}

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
  return SETTINGS_SECTIONS.some((section) => section.id === sectionId)
    ? (sectionId as SettingsSectionId)
    : DEFAULT_SETTINGS_SECTION_ID;
}

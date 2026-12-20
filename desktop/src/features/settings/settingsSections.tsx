/**
 * Settings section registry — the dialog shell renders whatever is listed
 * here and owns no section knowledge of its own (the dsh composition rule,
 * sized for a single desktop app: an array, not a plugin slot system).
 * Adding a section is one metadata entry + one component; the shell never
 * changes.
 *
 * Metadata (id, group, rail order, labels, availability) lives in
 * `settingsSectionMeta.ts` so the command palette can build its settings rows
 * without importing any section component — that is what keeps these pages out
 * of the eager startup chunk. This module attaches the components and icons,
 * and is reached only through the lazy `SettingsDialog` chunk, so the pages
 * load when Settings actually renders them.
 *
 * Every section is either backed by a real page (`availability: "available"`)
 * or renders the honest unavailable state from `UnavailableSection` — never a
 * dead button.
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
import { IdentitySection } from "../identity/IdentitySection";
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
import {
  SETTINGS_SECTION_META,
  type SettingsGroupId,
  type SettingsSectionId,
  type SettingsSectionMeta,
} from "./settingsSectionMeta";

// Metadata and the id/group vocabulary stay owned by settingsSectionMeta.ts;
// re-exported here so every existing import site keeps working unchanged.
export {
  DEFAULT_SETTINGS_SECTION_ID,
  SETTINGS_GROUPS,
  SETTINGS_SECTION_META,
  normalizeSettingsSectionId,
  type SettingsGroup,
  type SettingsGroupId,
  type SettingsSectionId,
  type SettingsSectionMeta,
} from "./settingsSectionMeta";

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

export interface SettingsSection extends SettingsSectionMeta {
  icon: LucideIcon;
  component: ComponentType<SettingsSectionProps>;
}

const gitPrsUnavailable = unavailableSettingsSection(
  "settings.section.gitPrs",
  "Git & PRs",
  "settings.unavailable.gitPrs",
  "Git and pull-request settings are not connected to Desktop yet. Repository changes are reviewed in the workspace inspector, not from Settings.",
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

/**
 * The renderable half of each section. Keyed by id so the metadata list stays
 * the single source of truth for order, labels and availability; the
 * `satisfies Record<SettingsSectionId, ...>` makes a missing or misspelled id
 * a type error rather than a section that silently disappears from the rail.
 */
const SECTION_RENDERERS = {
  instructions: { icon: ScrollText, component: InstructionsSection },
  skills: { icon: Puzzle, component: SkillsSection },
  plugins: { icon: SlidersHorizontal, component: PluginsSection },
  sessions: { icon: History, component: SessionsSection },
  "git-prs": { icon: GitBranch, component: gitPrsUnavailable },
  repositories: { icon: Folder, component: RepositoriesSection },
  "agent-config": { icon: Bot, component: ModelsSection },
  general: { icon: SettingsIcon, component: GeneralSection },
  notifications: { icon: Bell, component: NotificationsSection },
  keybindings: { icon: Keyboard, component: KeybindingsSection },
  "identity-access": { icon: KeyRound, component: IdentitySection },
  policy: { icon: ShieldCheck, component: policyUnavailable },
  members: { icon: Users, component: membersUnavailable },
  billing: { icon: CreditCard, component: billingUnavailable },
  usage: { icon: Gauge, component: UsageSection },
  activity: { icon: Activity, component: activityUnavailable },
  "audit-log": { icon: ListChecks, component: auditUnavailable },
} satisfies Record<
  SettingsSectionId,
  {
    icon: LucideIcon;
    component: ComponentType<SettingsSectionProps>;
  }
>;

export const SETTINGS_SECTIONS: readonly SettingsSection[] =
  SETTINGS_SECTION_META.map((meta) => ({
    ...meta,
    icon: SECTION_RENDERERS[meta.id].icon,
    component: SECTION_RENDERERS[meta.id].component,
  }));

/** Sections of one group, in rail order. */
export function settingsSectionsForGroup(
  group: SettingsGroupId,
): readonly SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) => section.group === group);
}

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
 * dead button, and never a disabled control that looks usable.
 */

import { lazy, Suspense, type ComponentType } from "react";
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
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  Project,
  SettingsSnapshot,
  SkillInfo,
} from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { useGitPanelClient } from "../gitprs/useGitPanelClient";

const GitPanel = lazy(() =>
  import("../gitprs/GitPanel").then((module) => ({ default: module.GitPanel })),
);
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
import {
  ActivitySection,
  AuditLogSection,
  BillingSection,
  MembersSection,
  PolicySection,
} from "./sections/OrganizationSections";
import { UsageSection } from "./sections/UsageSection";
import {
  SETTINGS_SECTION_META,
  type SettingsGroupId,
  type SettingsSectionId,
  type SettingsSectionMeta,
} from "./settingsSectionMeta";
import styles from "../management/ManagementWorkspace.module.css";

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
  /**
   * The active Session, when one is open. Git & PRs reads that Session's
   * workspace; the other sections ignore it. Optional because isolated hosts
   * and tests can render the dialog without a Session.
   */
  threadId?: string | null;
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

/**
 * Git & PRs (Agent group): the real Git panel for the open Session's
 * workspace, and an honest no-Session state otherwise. It is the same panel
 * the Inspector's git tab renders, so Settings adds no second Git
 * implementation and no settings writes of its own.
 */
function GitPrsSection({ runtime, threadId }: SettingsSectionProps) {
  const { t } = useTranslation();
  const client = useGitPanelClient(runtime, threadId ?? null);
  return (
    <section
      className={styles.section}
      data-settings-git-prs={threadId ? "panel" : "no-session"}
    >
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.gitPrs", "Git & PRs")}</h2>
        </div>
      </header>
      {threadId ? (
        <Suspense fallback={null}>
          <GitPanel client={client} workspaceKey={threadId} />
        </Suspense>
      ) : (
        <p className={styles.note} data-settings-git-prs-no-session="">
          {t(
            "settings.gitPrs.noSession",
            "Git & PRs reads the working tree, branches and pull requests for the open Session's workspace. Open or start a Session to see them here.",
          )}
        </p>
      )}
    </section>
  );
}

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
  "git-prs": { icon: GitBranch, component: GitPrsSection },
  repositories: { icon: Folder, component: RepositoriesSection },
  "agent-config": { icon: Bot, component: ModelsSection },
  general: { icon: SettingsIcon, component: GeneralSection },
  notifications: { icon: Bell, component: NotificationsSection },
  keybindings: { icon: Keyboard, component: KeybindingsSection },
  "identity-access": { icon: KeyRound, component: IdentitySection },
  policy: { icon: ShieldCheck, component: PolicySection },
  members: { icon: Users, component: MembersSection },
  billing: { icon: CreditCard, component: BillingSection },
  usage: { icon: Gauge, component: UsageSection },
  activity: { icon: Activity, component: ActivitySection },
  "audit-log": { icon: ListChecks, component: AuditLogSection },
} satisfies Record<
  SettingsSectionId,
  {
    icon: LucideIcon;
    component: ComponentType<SettingsSectionProps>;
  }
>;

/**
 * Availability overrides for sections whose backing is live app state rather
 * than a statically present feature. Git & PRs renders the real Git panel when
 * a Session is open and an honest no-Session state otherwise, so the dialog
 * and search treat it as backed. `settingsSectionMeta.ts` stays conservative
 * for the command palette, which registers its settings commands without a
 * Session-aware context.
 */
const AVAILABILITY_OVERRIDES: Partial<
  Record<SettingsSectionId, SettingsSectionMeta["availability"]>
> = {
  "git-prs": "available",
};

export const SETTINGS_SECTIONS: readonly SettingsSection[] =
  SETTINGS_SECTION_META.map((meta) => ({
    ...meta,
    availability: AVAILABILITY_OVERRIDES[meta.id] ?? meta.availability,
    icon: SECTION_RENDERERS[meta.id].icon,
    component: SECTION_RENDERERS[meta.id].component,
  }));

/** Sections of one group, in rail order. */
export function settingsSectionsForGroup(
  group: SettingsGroupId,
): readonly SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) => section.group === group);
}

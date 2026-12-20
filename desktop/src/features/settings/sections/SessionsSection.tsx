/**
 * Sessions (Agent group, T-238) — the defaults carried into every new
 * Session: its starting preset, how Goal completion is checked, and what
 * Enter does while a Turn is running. The default access preset stays in
 * General, where the safety defaults live.
 */

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";
import { ComposerBehaviorCard } from "./ComposerBehaviorCard";
import { DefaultPresetCard } from "./DefaultPresetCard";
import { GoalCheckingCard } from "./GoalCheckingCard";
import { InlineChatKeybindingCard } from "./InlineChatKeybindingCard";

export function SessionsSection(props: SettingsSectionProps) {
  const { settings, busy, scope, onUpdate } = props;
  return (
    <div className={styles.settingsGrid}>
      <DefaultPresetCard {...props} />
      <GoalCheckingCard
        settings={settings}
        busy={busy}
        scope={scope}
        onUpdate={onUpdate}
      />
      <ComposerBehaviorCard />
      <InlineChatKeybindingCard />
    </div>
  );
}

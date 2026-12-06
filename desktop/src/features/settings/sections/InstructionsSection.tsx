/**
 * Instructions (Agent group, T-238) — the prompt- and context-facing half
 * of agent configuration: the context meter for the configured default
 * model, above the agent-preset roster (a preset bundles the system
 * prompt and tool policy a Session starts with).
 */

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";
import { ContextMeterCard } from "./ContextMeterCard";
import { PresetsSection } from "./PresetsSection";

export function InstructionsSection(props: SettingsSectionProps) {
  return (
    <>
      <div className={styles.settingsGrid}>
        <ContextMeterCard settings={props.settings} />
      </div>
      <PresetsSection {...props} />
    </>
  );
}

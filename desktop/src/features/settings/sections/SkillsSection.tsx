/**
 * Skills (Agent group, T-238) — the standalone Skills page embedded as a
 * settings section, like Plugins. `onCreateSkill` is threaded from App so
 * "Create Skill" starts a real Session; when a host does not provide it,
 * SkillsPage disables that action instead of offering a dead button.
 */

import { SkillsPage } from "../../extensions/SkillsPage";
import type { SettingsSectionProps } from "../settingsSections";

export function SkillsSection({
  runtime,
  project,
  onCreateSkill,
}: SettingsSectionProps) {
  return (
    <SkillsPage
      runtime={runtime}
      project={project}
      onCreateSkill={onCreateSkill}
    />
  );
}

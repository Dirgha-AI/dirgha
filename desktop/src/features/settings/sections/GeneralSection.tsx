/**
 * General (Organization group, T-238) — the dsh General page adapted:
 * the default Session access preset first (the safety default every new
 * Session inherits unless it overrides), then machine-local language,
 * appearance and usage-data consent, application maintenance last.
 * Session-start defaults that are not safety policy — the starting preset,
 * Goal checking, busy-Enter behavior — live in Sessions, where they describe
 * a Session's start rather than this machine.
 */

import { useTranslation } from "react-i18next";

import { AppearanceSettings } from "../AppearanceSettings";
import { DictationSettingsCard } from "../DictationSettingsCard";
import { InlineCompletionsCard } from "../InlineCompletionsCard";
import { NextEditSettingsCard } from "../NextEditSettingsCard";
import { SavvySettings } from "../SavvySettings";
import type { SettingsSectionProps } from "../settingsSections";
import { LanguageCard } from "./LanguageCard";
import { DiagnosticsCard } from "./DiagnosticsCard";
import { PermissionCard } from "./PermissionCard";
import { ServiceCard } from "./ServiceCard";
import { UpdatesCard } from "./UpdatesCard";
import styles from "../../management/ManagementWorkspace.module.css";
import { TelemetrySettingsCard } from "../../telemetry/TelemetrySettingsCard";
import { WindowsCard } from "../../windows/WindowsCard";

export function GeneralSection(props: SettingsSectionProps) {
  const { runtime, project, settings, busy, scope, onUpdate } = props;
  const { t } = useTranslation();
  return (
    <div className={styles.settingsGrid}>
      <PermissionCard
        settings={settings}
        busy={busy}
        scope={scope}
        onUpdate={onUpdate}
      />
      <LanguageCard />
      <AppearanceSettings />
<InlineCompletionsCard
        settings={settings}
        busy={busy}
        scope={scope}
        onUpdate={onUpdate}
      />
      <NextEditSettingsCard
        settings={settings}
        busy={busy}
        scope={scope}
        onUpdate={onUpdate}
      />
      <DictationSettingsCard
        runtime={runtime}
        settings={settings}
        busy={busy}
        scope={scope}
        onUpdate={onUpdate}
      />
      <SavvySettings runtime={runtime} />
      <ServiceCard runtime={runtime} />
      <WindowsCard />
      <UpdatesCard runtime={runtime} />
      <TelemetrySettingsCard />
      <DiagnosticsCard runtime={runtime} project={project} />
      <aside
        className={styles.credits}
        aria-label={t("settings.credits.title", "Visual credits")}
      >
        <span className={styles.creditMark} aria-hidden="true" />
        <p>
          <strong>{t("settings.credits.title", "Visual credits")}</strong>
          <small>
            {t(
              "settings.credits.body",
              "Selected outline accents designed by The Icon Tree from Flaticon. Plugins and Skills empty-state marks from Phosphor Icons (MIT).",
            )}
          </small>
        </p>
      </aside>
    </div>
  );
}

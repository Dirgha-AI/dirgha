/**
 * Honest placeholder for a Settings section with no backing feature yet
 * (T-238): a heading, the words "Not available yet", and what is missing.
 * It renders no button — nothing here can be clicked into a dead end.
 * `unavailableSettingsSection` binds one description per section id in
 * the registry so the shell stays section-agnostic.
 */

import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";

export function unavailableSettingsSection(
  titleKey: string,
  title: string,
  descriptionKey: string,
  description: string,
): ComponentType<SettingsSectionProps> {
  return function UnavailableSettingsSection() {
    const { t } = useTranslation();
    return (
      <section className={styles.section}>
        <header className={styles.sectionHeader}>
          <div>
            <h2>{t(titleKey, title)}</h2>
          </div>
        </header>
        <p>
          <strong>{t("settings.unavailable.title", "Not available yet")}</strong>
        </p>
        <p className={styles.note}>{t(descriptionKey, description)}</p>
      </section>
    );
  };
}

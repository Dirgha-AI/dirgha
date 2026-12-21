/**
 * Honest placeholder for a Settings section with no backing feature yet
 * (T-238, DESK-01): a heading, the status words "Not available yet", what is
 * missing, and where the same information lives today.
 *
 * Every placeholder reads the same way on purpose — status, `Missing`,
 * `Where to find it today` — so a reader learns the pattern once. `Missing`
 * says what Settings cannot do yet; the second line names the real in-app
 * surface that already holds the data (the Inspector's git tab, the
 * Enterprise workspace, General diagnostics) instead of leaving the reader
 * with a dead end or a promise.
 *
 * It renders no button, input, select or link: nothing here can be clicked
 * into a dead end, and no control looks enabled when it is not.
 * `unavailableSettingsSection` binds one copy block per section id in the
 * registry so the shell stays section-agnostic.
 */

import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";

/** One placeholder's copy: what is missing, and where it lives today. */
export interface UnavailableSectionCopy {
  titleKey: string;
  title: string;
  /** What Settings cannot do yet, in one sentence. */
  missingKey: string;
  missing: string;
  /** The real surface holding the same data today, in one sentence. */
  whereKey: string;
  where: string;
}

export function unavailableSettingsSection(
  sectionId: string,
  copy: UnavailableSectionCopy,
): ComponentType<SettingsSectionProps> {
  return function UnavailableSettingsSection() {
    const { t } = useTranslation();
    return (
      <section
        className={styles.section}
        data-settings-unavailable={sectionId}
      >
        <header className={styles.sectionHeader}>
          <div>
            <h2>{t(copy.titleKey, copy.title)}</h2>
          </div>
        </header>
        <p>
          <strong>{t("settings.unavailable.title", "Not available yet")}</strong>
        </p>
        <p className={styles.note} data-settings-missing="">
          <strong>{t("settings.unavailable.missingLabel", "Missing")}</strong>{" "}
          {t(copy.missingKey, copy.missing)}
        </p>
        <p className={styles.note} data-settings-where="">
          <strong>
            {t("settings.unavailable.whereLabel", "Where to find it today")}
          </strong>{" "}
          {t(copy.whereKey, copy.where)}
        </p>
      </section>
    );
  };
}

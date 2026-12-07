/**
 * Repositories (Review group, T-238) — the repository this Settings
 * dialog is scoped to, read-only: Desktop works one project at a time,
 * and that project's name, path, and trust state are real data the dialog
 * already has. Connecting more repositories from Settings is stated as
 * not available yet rather than implied by a dead control.
 */

import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";

export function RepositoriesSection({ project }: SettingsSectionProps) {
  const { t } = useTranslation();
  return (
    <section className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.repositories", "Repositories")}</h2>
        </div>
      </header>
      {project ? (
        <section className={styles.formCard}>
          <div>
            <h3>{project.displayName}</h3>
          </div>
          <dl className={styles.metadata}>
            <div>
              <dt>{t("settings.repositories.path", "Path")}</dt>
              <dd>{project.canonicalPath}</dd>
            </div>
            <div>
              <dt>{t("settings.repositories.trust", "Trust")}</dt>
              <dd>{project.trustState}</dd>
            </div>
            <div>
              <dt>{t("settings.repositories.scope", "Settings scope")}</dt>
              <dd>
                {t(
                  "settings.repositories.scopeValue",
                  "The open project — switch projects from the sidebar to change it.",
                )}
              </dd>
            </div>
          </dl>
        </section>
      ) : (
        <p className={styles.note}>
          {t(
            "settings.repositories.noProject",
            "Open a project to see the repository connected here.",
          )}
        </p>
      )}
      <p className={styles.note}>
        <strong>{t("settings.unavailable.title", "Not available yet")}</strong>{" "}
        {t(
          "settings.repositories.limitation",
          "connecting or managing additional repositories from Settings. Use the sidebar to open or switch projects.",
        )}
      </p>
    </section>
  );
}

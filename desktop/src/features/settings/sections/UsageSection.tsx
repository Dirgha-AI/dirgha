/**
 * Usage (Organization group, T-238) — a table of the model capacity this
 * workspace is configured to use, from the settings snapshot's resolved
 * model list. Live token-usage reporting has no backing API in Desktop
 * yet, so the table shows configured capacity (context window, max
 * output, source) and says exactly that; no usage numbers are invented.
 */

import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

export function UsageSection({ settings }: SettingsSectionProps) {
  const { t } = useTranslation();
  const models = settings?.models ?? [];
  return (
    <section className={styles.section}>
      <header className={styles.sectionHeader}>
        <div>
          <h2>{t("settings.section.usage", "Usage")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.usage.description",
          "Configured model capacity for this workspace. Live token usage reporting is not available yet in Desktop settings.",
        )}
      </p>
      <table className={styles.usageTable}>
        <thead>
          <tr>
            <th scope="col">{t("settings.usage.model", "Model")}</th>
            <th scope="col">
              {t("settings.usage.contextWindow", "Context window")}
            </th>
            <th scope="col">
              {t("settings.usage.maxOutput", "Max output tokens")}
            </th>
            <th scope="col">{t("settings.usage.source", "Source")}</th>
          </tr>
        </thead>
        <tbody>
          {models.length ? (
            models.map((model) => (
              <tr key={model.id}>
                <td>{model.id}</td>
                <td>{formatCount(model.contextWindow)}</td>
                <td>{formatCount(model.maxOutputTokens)}</td>
                <td>{model.source}</td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={4}>
                {t(
                  "settings.usage.noModels",
                  "No models are configured yet.",
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}

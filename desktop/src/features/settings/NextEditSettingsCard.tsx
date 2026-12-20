/**
 * Editor assist toggle — shared by inline ghost text and next-edit
 * suggestions.
 *
 * Off by default. The checkbox writes the shared
 * `editor.inlineCompletions.enabled` preference through `settings/update`;
 * it never uses localStorage and never logs editor content.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  SettingsSnapshot,
} from "../../generated/app-server";
import {
  nextEditPreferencePatch,
  readNextEditSettings,
} from "../nextEdit/settings";
import styles from "../management/ManagementWorkspace.module.css";

interface NextEditSettingsCardProps {
  settings: SettingsSnapshot | null;
  busy: boolean;
  scope: ConfigScope;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
}

export function NextEditSettingsCard({
  settings,
  busy,
  scope,
  onUpdate,
}: NextEditSettingsCardProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const toggleId = useId();
  const statusId = useId();
  const config = readNextEditSettings(settings);

  const onChange = (enabled: boolean) => {
    void onUpdate(nextEditPreferencePatch(enabled), scope);
  };

  return (
    <section className={styles.formCard} aria-labelledby={headingId}>
      <header>
        <div>
          <h2 id={headingId}>
            {t("settings.nextEdit.title", "Editor suggestions")}
          </h2>
          <p className={styles.cardDescription}>
            {t(
              "settings.nextEdit.description",
              "Optional inline suggestions in the file editor: ghost text and predicted next-edit locations. Off by default; no telemetry.",
            )}
          </p>
        </div>
      </header>
      <div className={styles.formGrid}>
        <label htmlFor={toggleId}>
          <input
            id={toggleId}
            type="checkbox"
            checked={config.enabled}
            disabled={busy}
            aria-describedby={statusId}
            onChange={(event) => onChange(event.target.checked)}
          />{" "}
          {t(
            "settings.nextEdit.toggle",
            "Enable inline editor suggestions",
          )}
        </label>
      </div>
      <p
        id={statusId}
        role="status"
        className={styles.note}
        data-next-edit-enabled={config.enabled}
      >
        {config.enabled
          ? t(
              "settings.nextEdit.statusEnabled",
              "Editor suggestions are on. Next-edit hints appear after an edit; Tab accepts and Esc dismisses.",
            )
          : t(
              "settings.nextEdit.statusDisabled",
              "Editor suggestions are off. The editor sends no suggestion requests.",
            )}
      </p>
      <p className={styles.note}>
        {t(
          "settings.nextEdit.budget",
          "Predictions are cancelled after a {{budget}} ms latency budget.",
          { budget: config.latencyBudgetMs },
        )}
      </p>
    </section>
  );
}

/**
 * Editor ghost text — opt-in inline completions.
 *
 * Off by default. The toggle persists through `settings/update` (the same
 * config-backed settings snapshot the rest of Desktop uses), never through
 * localStorage. No editor content is logged or telemetered.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";

import type {
  ConfigScope,
  JsonObject,
  SettingsSnapshot,
} from "../../generated/app-server";
import {
  inlineCompletionAvailability,
  readInlineCompletionSettings,
} from "../workbench/ghostText";
import styles from "../management/ManagementWorkspace.module.css";

interface InlineCompletionsCardProps {
  settings: SettingsSnapshot | null;
  busy: boolean;
  scope: ConfigScope;
  onUpdate(
    patch: JsonObject,
    scope: ConfigScope,
    riskAcknowledged?: boolean,
  ): Promise<boolean>;
}

export function InlineCompletionsCard({
  settings,
  busy,
  scope,
  onUpdate,
}: InlineCompletionsCardProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const toggleId = useId();
  const statusId = useId();
  const config = readInlineCompletionSettings(settings);
  const availability = inlineCompletionAvailability(settings);

  const onChange = (enabled: boolean) => {
    void onUpdate(
      { editor: { inlineCompletions: { enabled } } },
      scope,
    );
  };

  let status = t(
    "settings.inlineCompletions.statusDisabled",
    "Ghost text is off. The editor sends no completion requests.",
  );
  if (config.enabled && availability.available) {
    status = t(
      "settings.inlineCompletions.statusEnabled",
      "Ghost text is on. Typing asks your configured Agent model for a short continuation; Tab accepts and Esc dismisses.",
    );
  } else if (availability.reason === "no_model") {
    status = t(
      "settings.inlineCompletions.statusNoModel",
      "Ghost text is on, but no Agent model is selected. Choose a model under Settings → Models & providers.",
    );
  } else if (availability.reason === "no_provider") {
    status = t(
      "settings.inlineCompletions.statusNoProvider",
      "Ghost text is on, but no model provider is configured. Connect a provider under Settings → Models & providers.",
    );
  }

  return (
    <section className={styles.formCard} aria-labelledby={headingId}>
      <header>
        <div>
          <h2 id={headingId}>
            {t("settings.inlineCompletions.title", "Editor ghost text")}
          </h2>
          <p className={styles.cardDescription}>
            {t(
              "settings.inlineCompletions.description",
              "Optional inline completions in the file editor, backed by your configured Agent model (BYOK or a local model). Off by default; no telemetry.",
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
            "settings.inlineCompletions.toggle",
            "Enable inline ghost-text suggestions",
          )}
        </label>
      </div>
      <p
        id={statusId}
        role="status"
        className={styles.note}
        data-ghost-text-enabled={config.enabled}
      >
        {status}
      </p>
      <p className={styles.note}>
        {t(
          "settings.inlineCompletions.budget",
          "Requests debounce for {{debounce}} ms and are dropped after a {{budget}} ms latency budget. Suggestions are discarded on the next keystroke.",
          {
            debounce: config.debounceMs,
            budget: config.latencyBudgetMs,
          },
        )}
      </p>
    </section>
  );
}

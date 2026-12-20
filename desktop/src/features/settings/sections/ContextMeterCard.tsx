/**
 * Context meter (Instructions, T-238) — how much of the configured default
 * model's context window one reply may use. Derived only from the settings
 * snapshot the dialog already loaded (`agents.defaults` + the resolved
 * model list in `settings.models`); there is no per-Session token counter
 * in Settings, so the meter states capacities, never live usage, and says
 * so when a value is unknown instead of inventing one.
 */

import { useTranslation } from "react-i18next";

import type { SettingsSnapshot } from "../../../generated/app-server";
import { SETTINGS_ANCHORS } from "../settingsAnchors";
import styles from "../../management/ManagementWorkspace.module.css";

export interface ContextMeterData {
  modelId: string | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** Share of the context window a single reply may use, in percent. */
  percent: number | null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value)
        : null;
  return parsed !== null && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function contextMeterData(
  settings: SettingsSnapshot | null,
): ContextMeterData {
  const defaults = record(record(settings?.agents).defaults);
  const configuredModel =
    typeof defaults.model === "string" && defaults.model
      ? defaults.model
      : null;
  const models = settings?.models ?? [];
  const entry =
    models.find((model) => model.id === configuredModel) ?? models[0] ?? null;
  const contextWindow = positiveNumber(entry?.contextWindow);
  const maxOutputTokens =
    positiveNumber(defaults.maxTokens) ??
    positiveNumber(entry?.maxOutputTokens);
  const percent =
    contextWindow !== null && maxOutputTokens !== null
      ? Math.min(100, Math.round((maxOutputTokens / contextWindow) * 1000) / 10)
      : null;
  return {
    modelId: configuredModel ?? entry?.id ?? null,
    contextWindow,
    maxOutputTokens,
    percent,
  };
}

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

export function ContextMeterCard({
  settings,
}: {
  settings: SettingsSnapshot | null;
}) {
  const { t } = useTranslation();
  const { modelId, contextWindow, maxOutputTokens, percent } =
    contextMeterData(settings);
  return (
    <section id={SETTINGS_ANCHORS.contextMeter} className={styles.formCard}>
      <header>
        <div>
          <h2>{t("settings.contextMeter.title", "Context meter")}</h2>
        </div>
      </header>
      <p className={styles.note}>
        {t(
          "settings.contextMeter.description",
          "The configured default model's context window, and the share of it a single reply may use. This is configured capacity, not live Session usage.",
        )}
      </p>
      {modelId && percent !== null && contextWindow !== null && maxOutputTokens !== null ? (
        <>
          <p>
            <strong>
              {t("settings.contextMeter.model", "Default model")}: {modelId}
            </strong>
          </p>
          <div
            className={styles.contextMeterTrack}
            role="meter"
            aria-label={t("settings.contextMeter.title", "Context meter")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={t(
              "settings.contextMeter.value",
              "{{max}} / {{window}} tokens ({{percent}}%)",
              {
                max: formatCount(maxOutputTokens),
                window: formatCount(contextWindow),
                percent,
              },
            )}
          >
            <div
              className={styles.contextMeterFill}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className={styles.note}>
            {t(
              "settings.contextMeter.value",
              "{{max}} / {{window}} tokens ({{percent}}%)",
              {
                max: formatCount(maxOutputTokens),
                window: formatCount(contextWindow),
                percent,
              },
            )}
          </p>
        </>
      ) : (
        <p className={styles.note}>
          {t(
            "settings.contextMeter.unavailable",
            "No model context information is available. Configure a default model in Agent config to see its context meter.",
          )}
        </p>
      )}
    </section>
  );
}

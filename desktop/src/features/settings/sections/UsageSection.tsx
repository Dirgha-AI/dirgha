/**
 * Usage (Organization group, T-238) — configured model capacity from the
 * settings snapshot, plus live hosted-message quota when a control plane
 * is connected (GET /api/v1/chat/quota). When no control plane answers,
 * the quota block says so plainly and the capacity table stands alone;
 * no usage numbers are ever invented.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { SettingsSectionProps } from "../settingsSections";
import styles from "../../management/ManagementWorkspace.module.css";
import {
  ControlPlaneClient,
  targetOf,
  type ChatQuota,
} from "../../controlplane/controlPlaneClient";
import {
  connectionUsable,
  loadConnection,
} from "../../controlplane/controlPlaneConnection";
import { quotaRows } from "./usageQuota";

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

type QuotaState = "idle" | "loading" | "ready" | "unavailable";

export function UsageSection({ settings }: SettingsSectionProps) {
  const { t } = useTranslation();
  const models = settings?.models ?? [];
  const [quota, setQuota] = useState<ChatQuota | null>(null);
  const [quotaState, setQuotaState] = useState<QuotaState>("idle");

  useEffect(() => {
    const connection = loadConnection();
    if (!connectionUsable(connection)) {
      setQuotaState("unavailable");
      return;
    }
    const client = new ControlPlaneClient(targetOf(connection));
    const controller = new AbortController();
    setQuotaState("loading");
    void (async () => {
      try {
        const identity = await client.identity(controller.signal);
        const workspaceId =
          connection.workspaceId ?? identity.workspaces[0]?.id ?? "";
        const next = await client.chatQuota(workspaceId, controller.signal);
        if (!controller.signal.aborted) {
          setQuota(next);
          setQuotaState("ready");
        }
      } catch {
        if (!controller.signal.aborted) setQuotaState("unavailable");
      }
    })();
    return () => controller.abort();
  }, []);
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
          "Configured model capacity for this workspace, plus live hosted-message quota when a control plane is connected.",
        )}
      </p>
      {quotaState === "loading" && (
        <p className={styles.note}>
          {t("settings.usage.quota.loading", "Checking live quota…")}
        </p>
      )}
      {quotaState === "ready" && quota && (
        <table className={styles.usageTable}>
          <tbody>
            {quotaRows(quota).map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  {t(`settings.usage.quota.${row.key}`, row.label)}
                </th>
                <td>{row.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {quotaState === "unavailable" && (
        <p className={styles.note}>
          {t(
            "settings.usage.quota.unavailable",
            "Live quota is unavailable — connect a control plane in Connection settings to see hosted-message usage here.",
          )}
        </p>
      )}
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

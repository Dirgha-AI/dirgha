import { Pause, Pencil, Play, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { AutomationDto } from "../../controlplane/controlPlaneContract";
import page from "../../management/ManagementWorkspace.module.css";
import { formatTimestamp, scheduleSummary } from "./automationEditor";

interface WorkspaceAutomationCardProps {
  automation: AutomationDto;
  layout: "narrow" | "medium" | "wide";
  busy: boolean;
  onToggle(): void;
  onRunNow(): void;
  onEdit(): void;
  onRemove(): void;
}

/** One automation row: what it does, when it ran, and the four actions. */
export function WorkspaceAutomationCard({
  automation,
  layout,
  busy,
  onToggle,
  onRunNow,
  onEdit,
  onRemove,
}: WorkspaceAutomationCardProps) {
  const { t } = useTranslation();
  return (
    <article className={page.card} data-layout={layout} data-enabled={automation.enabled}>
      <header>
        <div>
          <p className={page.eyebrow}>{scheduleSummary(automation)}</p>
          <h3>{automation.name}</h3>
        </div>
        <div className={page.headerActions}>
          <span className={page.badge} data-status={automation.enabled ? "enabled" : "paused"}>
            {automation.enabled
              ? t("automations.workspace.statusEnabled", "Enabled")
              : t("automations.workspace.statusPaused", "Paused")}
          </span>
          {automation.triggerType === "webhook" ? (
            <span className={page.badge}>{t("automations.workspace.webhook", "Webhook")}</span>
          ) : null}
        </div>
      </header>
      <p>{automation.prompt || t("automations.workspace.noPrompt", "No prompt stored.")}</p>
      <dl className={page.metadata}>
        <div>
          <dt>{t("automations.workspace.lastRun", "Last run")}</dt>
          <dd>
            {formatTimestamp(automation.lastRunAt, t("automations.workspace.never", "Never"))}
          </dd>
        </div>
        <div>
          <dt>{t("automations.workspace.nextRun", "Next run")}</dt>
          <dd>
            {automation.enabled
              ? formatTimestamp(
                  automation.nextRunAt,
                  t("automations.workspace.unscheduled", "Not scheduled"),
                )
              : t("automations.workspace.wontFire", "Paused — will not fire")}
          </dd>
        </div>
        <div>
          <dt>{t("automations.workspace.timezone", "Timezone")}</dt>
          <dd>{automation.timezone || "UTC"}</dd>
        </div>
      </dl>
      <footer className={page.cardActions}>
        <button
          type="button"
          role="switch"
          aria-checked={automation.enabled}
          aria-label={t("automations.workspace.toggle", "Enable {{name}}", {
            name: automation.name,
          })}
          disabled={busy}
          onClick={onToggle}
        >
          {automation.enabled ? <Pause size={14} /> : <Play size={14} />}
          {automation.enabled
            ? t("automations.workspace.pause", "Pause")
            : t("automations.workspace.enable", "Enable")}
        </button>
        <button type="button" disabled={busy} onClick={onRunNow}>
          <Play size={14} />
          {t("automations.workspace.runNow", "Run now")}
        </button>
        <button type="button" onClick={onEdit}>
          <Pencil size={14} />
          {t("automations.workspace.edit", "Edit")}
        </button>
        <button type="button" disabled={busy} onClick={onRemove}>
          <Trash2 size={14} />
          {t("automations.workspace.remove", "Delete")}
        </button>
      </footer>
    </article>
  );
}

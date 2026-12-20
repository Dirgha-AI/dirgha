import { useTranslation } from "react-i18next";

import type { AutomationTriggerType } from "../../controlplane/controlPlaneContract";
import page from "../../management/ManagementWorkspace.module.css";
import {
  AUTOMATION_LIMITS,
  type AutomationFormValues,
  type ValidationIssue,
} from "./automationEditor";
import styles from "./WorkspaceAutomations.module.css";

interface AutomationEditorFormProps {
  values: AutomationFormValues;
  issues: ValidationIssue[];
  /** UTC preview of the next run; the server's nextRunAt stays authoritative. */
  preview: Date | null;
  busy: boolean;
  narrow: boolean;
  onChange(values: AutomationFormValues): void;
  onCancel(): void;
  onSave(): void;
}

/** The inline editor. It validates nothing itself; the panel owns the rules. */
export function AutomationEditorForm({
  values,
  issues,
  preview,
  busy,
  narrow,
  onChange,
  onCancel,
  onSave,
}: AutomationEditorFormProps) {
  const { t } = useTranslation();
  const issuesFor = (field: ValidationIssue["field"]) =>
    issues.filter((issue) => issue.field === field);

  return (
    <section
      className={page.formCard}
      aria-label={t("automations.workspace.editor", "Automation editor")}
    >
      <header>
        <div>
          <p className={page.eyebrow}>
            {values.id
              ? t("automations.workspace.editHeading", "Edit automation")
              : t("automations.workspace.new", "New automation")}
          </p>
          <h3>{t("automations.workspace.formTitle", "Schedule and prompt")}</h3>
        </div>
        <button type="button" onClick={onCancel}>
          {t("automations.workspace.cancel", "Cancel")}
        </button>
      </header>
      <div className={`${page.formGrid} ${styles.form}`} data-columns={narrow ? 1 : 2}>
        <label>
          {t("automations.workspace.name", "Name")}
          <input
            value={values.name}
            maxLength={AUTOMATION_LIMITS.nameLength}
            onChange={(event) => onChange({ ...values, name: event.target.value })}
          />
          {issuesFor("name").map((issue) => (
            <small key={issue.message} className={styles.issue}>
              {issue.message}
            </small>
          ))}
        </label>
        <label>
          {t("automations.workspace.trigger", "Schedule")}
          <select
            value={values.triggerType}
            disabled={Boolean(values.id) || values.triggerType === "webhook"}
            onChange={(event) =>
              onChange({
                ...values,
                triggerType: event.target.value as AutomationTriggerType,
              })
            }
          >
            <option value="cron">{t("automations.workspace.cron", "Cron (UTC)")}</option>
            <option value="interval">
              {t("automations.workspace.interval", "Interval (minutes)")}
            </option>
            {values.triggerType === "webhook" ? (
              <option value="webhook">{t("automations.workspace.webhook", "Webhook")}</option>
            ) : null}
          </select>
        </label>
        {values.triggerType !== "webhook" ? (
          <label className={page.wideField}>
            {values.triggerType === "cron"
              ? t("automations.workspace.cronExpression", "Cron expression")
              : t("automations.workspace.intervalMinutes", "Minutes between runs")}
            <input
              value={values.schedule}
              placeholder={values.triggerType === "cron" ? "0 9 * * 1-5" : "60"}
              onChange={(event) => onChange({ ...values, schedule: event.target.value })}
            />
            <small>
              {values.triggerType === "cron"
                ? t(
                    "automations.workspace.cronHint",
                    "5 fields: minute hour day-of-month month day-of-week. Numeric values, ranges, lists and steps.",
                  )
                : t(
                    "automations.workspace.intervalHint",
                    "Whole minutes from 5 to 10080 (one week).",
                  )}
            </small>
            {issuesFor("schedule").map((issue) => (
              <small key={issue.message} className={styles.issue}>
                {issue.message}
              </small>
            ))}
            {preview ? (
              <small className={styles.preview}>
                {t("automations.workspace.preview", "Next run (UTC): {{when}}", {
                  when: preview.toISOString(),
                })}
              </small>
            ) : null}
          </label>
        ) : null}
        <label className={page.wideField}>
          {t("automations.workspace.prompt", "Prompt")}
          <textarea
            rows={6}
            value={values.prompt}
            maxLength={AUTOMATION_LIMITS.promptLength}
            onChange={(event) => onChange({ ...values, prompt: event.target.value })}
            placeholder={t(
              "automations.workspace.promptPlaceholder",
              "Describe the recurring task and what a finished run looks like.",
            )}
          />
          {issuesFor("prompt").map((issue) => (
            <small key={issue.message} className={styles.issue}>
              {issue.message}
            </small>
          ))}
        </label>
        <label className={page.checkboxField}>
          <input
            type="checkbox"
            checked={values.enabled}
            onChange={(event) => onChange({ ...values, enabled: event.target.checked })}
          />
          {t("automations.workspace.enabledField", "Enabled when saved")}
        </label>
      </div>
      <footer className={page.formActions}>
        <span>
          {t(
            "automations.workspace.noExecution",
            "Saving never runs anything. Only the control plane executes a queued run.",
          )}
        </span>
        <button type="button" onClick={onCancel}>
          {t("automations.workspace.cancel", "Cancel")}
        </button>
        <button
          className={page.primaryButton}
          type="button"
          disabled={busy}
          onClick={onSave}
        >
          {values.id
            ? t("automations.workspace.save", "Save automation")
            : t("automations.workspace.create", "Create automation")}
        </button>
      </footer>
    </section>
  );
}

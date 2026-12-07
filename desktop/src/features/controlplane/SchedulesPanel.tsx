import { CalendarClock, Plus, RefreshCw } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { confirmAction } from "../../platform/confirmAction";
import type { ScheduleDto } from "./controlPlaneContract";
import type { SchedulesState } from "./useControlPlane";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./ControlPlane.module.css";

interface SchedulesPanelProps {
  state: SchedulesState;
}

/** Mirrors web's Automations truncation (dirgha-web Console.tsx). */
function truncateScheduleCommand(command: string): string {
  return command.length > 48 ? `${command.slice(0, 48)}…` : command;
}

export function SchedulesPanel({ state }: SchedulesPanelProps) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [cron, setCron] = useState("");
  const [command, setCommand] = useState("");
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  /** A null or unreadable time means the server has recorded no run for it. */
  const formatRunTime = (iso: string | null): string => {
    if (!iso) return t("controlPlane.schedules.notScheduledYet", "not scheduled yet");
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? t("controlPlane.schedules.notScheduledYet", "not scheduled yet")
      : date.toLocaleString();
  };

  if (state.loading && !state.loaded) {
    return (
      <p className={styles.loading} role="status">
        {t("controlPlane.schedules.loading", "Loading schedules…")}
      </p>
    );
  }

  if (state.error && !state.loaded) {
    return (
      <div className={styles.failure} role="alert">
        <h2>{t("controlPlane.schedules.unreachableTitle", "Schedules are unavailable")}</h2>
        <p>{state.error.message}</p>
        <button className={page.secondaryButton} type="button" onClick={state.reload}>
          <RefreshCw size={14} />
          {t("controlPlane.retry", "Try again")}
        </button>
      </div>
    );
  }

  if (!state.loaded) {
    return (
      <div className={styles.emptyState}>
        <CalendarClock size={22} strokeWidth={1.6} />
        <h2>{t("controlPlane.schedules.notConnectedTitle", "Schedules need a control plane connection")}</h2>
        <p>
          {t(
            "controlPlane.schedules.notConnectedBody",
            "Schedules are stored by the control plane for a workspace, so there are none to show while this window is not connected. Connect above to list and create them.",
          )}
        </p>
      </div>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const created = await state.create({
      name: name.trim(),
      cronExpr: cron.trim(),
      command: command.trim(),
    });
    if (created) {
      setName("");
      setCron("");
      setCommand("");
    }
  };

  const remove = async (schedule: ScheduleDto) => {
    if (state.busyId) return;
    if (
      !(await confirmAction(
        t(
          "controlPlane.schedules.deleteConfirm",
          'Delete schedule "{{name}}"? This removes the stored schedule.',
          { name: schedule.name },
        ),
        {
          confirmLabel: t("controlPlane.schedules.delete", "Delete"),
          destructive: true,
        },
      ))
    ) {
      return;
    }
    await state.remove(schedule);
  };

  return (
    <div className={styles.schedules}>
      <div className={styles.schedulesHead}>
        <h2>{t("controlPlane.schedules.title", "Schedules")}</h2>
        <span className={styles.badge} data-tone="approved">
          {t("controlPlane.schedules.count", "{{count}} stored", { count: state.schedules.length })}
        </span>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={state.reload}
          disabled={state.loading}
        >
          <RefreshCw size={14} />
          {state.loading
            ? t("controlPlane.schedules.refreshing", "Refreshing…")
            : t("controlPlane.schedules.refresh", "Refresh schedules")}
        </button>
      </div>
      <p className={styles.dim}>
        {t(
          "controlPlane.schedules.storedNote",
          "Stored only — execution happens only via an executor configured on the server, so no runs happen from this list. The server computes the next run for a valid, enabled cron expression.",
        )}
      </p>
      {state.actionError ? (
        <p className={page.errorBanner} role="alert">
          {state.actionError.message}
        </p>
      ) : null}

      {state.schedules.length === 0 ? (
        <div className={styles.emptyState}>
          <CalendarClock size={22} strokeWidth={1.6} />
          <h2>{t("controlPlane.schedules.emptyTitle", "No schedules stored yet")}</h2>
          <p>
            {t(
              "controlPlane.schedules.emptyBody",
              "Create one to store a repeating command for this workspace — a name, when it should run (cron), and the command. It is stored only for now: execution happens only via an executor configured on the server, so nothing runs from this list.",
            )}
          </p>
          <button
            className={page.primaryButton}
            type="button"
            onClick={() => nameInputRef.current?.focus()}
          >
            <Plus size={14} />
            {t("controlPlane.schedules.create", "Create a schedule")}
          </button>
        </div>
      ) : (
        <div className={styles.scheduleTableWrap} tabIndex={0}>
          <table className={styles.scheduleTable}>
            <thead>
              <tr>
                <th>{t("controlPlane.schedules.col.name", "Name")}</th>
                <th>{t("controlPlane.schedules.col.schedule", "Schedule")}</th>
                <th>{t("controlPlane.schedules.col.command", "Command")}</th>
                <th>{t("controlPlane.schedules.col.enabled", "Enabled")}</th>
                <th>{t("controlPlane.schedules.col.lastRun", "Last run")}</th>
                <th>{t("controlPlane.schedules.col.nextRun", "Next run")}</th>
                <th>{t("controlPlane.schedules.col.actions", "Actions")}</th>
              </tr>
            </thead>
            <tbody>
              {state.schedules.map((schedule) => (
                <tr key={schedule.id}>
                  <td>{schedule.name}</td>
                  <td>
                    <code>{schedule.cronExpr}</code>
                  </td>
                  <td title={schedule.command}>
                    <code>{truncateScheduleCommand(schedule.command)}</code>
                  </td>
                  <td>
                    <span className={styles.badge} data-tone={schedule.enabled ? "approved" : "neutral"}>
                      {schedule.enabled
                        ? t("controlPlane.schedules.enabled", "Enabled")
                        : t("controlPlane.schedules.disabled", "Disabled")}
                    </span>
                  </td>
                  <td>{formatRunTime(schedule.lastRunAt)}</td>
                  <td>{formatRunTime(schedule.nextRunAt)}</td>
                  <td>
                    <div className={styles.scheduleActions}>
                      <button
                        className={page.secondaryButton}
                        type="button"
                        disabled={state.busyId === schedule.id}
                        onClick={() => void state.toggle(schedule)}
                      >
                        {schedule.enabled
                          ? t("controlPlane.schedules.disable", "Disable")
                          : t("controlPlane.schedules.enable", "Enable")}
                      </button>
                      <button
                        className={styles.dangerButton}
                        type="button"
                        disabled={state.busyId === schedule.id}
                        onClick={() => void remove(schedule)}
                      >
                        {t("controlPlane.schedules.delete", "Delete")}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form className={styles.scheduleForm} onSubmit={(event) => void submit(event)}>
        <h2>{t("controlPlane.schedules.createTitle", "Create schedule")}</h2>
        <div className={styles.formGrid}>
          <label className={styles.field}>
            <span>{t("controlPlane.schedules.name", "Name")}</span>
            <input
              id="cp-schedule-name"
              ref={nameInputRef}
              type="text"
              placeholder="nightly-report"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <label className={styles.field}>
            <span>{t("controlPlane.schedules.cron", "Schedule (cron expression)")}</span>
            <input
              id="cp-schedule-cron"
              type="text"
              placeholder="0 9 * * 1-5"
              value={cron}
              onChange={(event) => setCron(event.target.value)}
              required
            />
            <small>
              {t(
                "controlPlane.schedules.cronHint",
                "Five-field cron. The server computes the next run for a valid expression; execution happens only via an executor configured on the server.",
              )}
            </small>
          </label>
          <label className={styles.field}>
            <span>{t("controlPlane.schedules.command", "Command")}</span>
            <input
              id="cp-schedule-command"
              type="text"
              placeholder="Summarise yesterday's traces"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              required
            />
          </label>
        </div>
        {state.formError ? (
          <p className={page.errorBanner} role="alert">
            {state.formError.message}
          </p>
        ) : null}
        <div className={page.formActions}>
          <button className={page.primaryButton} type="submit" disabled={state.creating}>
            {state.creating
              ? t("controlPlane.schedules.creating", "Creating…")
              : t("controlPlane.schedules.createTitle", "Create schedule")}
          </button>
        </div>
      </form>
    </div>
  );
}

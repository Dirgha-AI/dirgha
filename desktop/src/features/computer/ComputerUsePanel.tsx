import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { ClientRuntime } from "../../rpc/contracts";
import { useViewportWidth } from "../browser/BrowserUsePanel";
import { ComputerUseSetup } from "./ComputerUseSetup";
import type { SavvyTarget, SavvyTaskClient, TaskPhase } from "./savvyClient";
import { createRuntimeSavvySetupRunner, type SavvySetupRunner } from "./savvySetup";
import { useComputerTask } from "./useComputerTask";
import styles from "./ComputerUsePanel.module.css";

export type ComputerLayout = "narrow" | "medium" | "wide";

/** Same three breakpoints as the browser panel so panes line up. */
export function computerLayout(width: number): ComputerLayout {
  if (width < 640) return "narrow";
  if (width < 1080) return "medium";
  return "wide";
}

const TARGETS: readonly SavvyTarget[] = ["desktop", "browser", "terminal", "phone"];

const PHASE_LABEL: Record<TaskPhase, string> = {
  running: "Agent is driving",
  paused: "Agent paused — you have control",
  waiting_approval: "Waiting for your approval",
  stopped: "Task stopped",
  completed: "Task completed",
  failed: "Task failed",
};

export interface ComputerUsePanelProps {
  /** Null or omitted means no bridge is attached: the panel says so. */
  client?: SavvyTaskClient | null;
  /** Opens Settings → General → Computer use so the engine can be enabled. */
  onOpenSettings?: () => void;
  /** Sidecar runtime for the one-step setup (`savvy/setup`). */
  runtime?: ClientRuntime | null;
  /** Explicit setup runner (tests); defaults to the runtime-backed runner. */
  setup?: SavvySetupRunner | null;
}

/**
 * Desktop computer-use panel (not browser-only): start a task, watch the
 * agent-control state, approve or deny destructive requests, stop or take
 * over, and keep screenshots plus the event log as artifacts. When the
 * engine is unavailable the panel offers the one-step setup flow.
 */
export function ComputerUsePanel({
  client = null,
  onOpenSettings,
  runtime = null,
  setup,
}: ComputerUsePanelProps) {
  const { t } = useTranslation();
  const run = useComputerTask(client);
  const layout = computerLayout(useViewportWidth());
  const available = !run.unavailableReason;
  const active =
    run.phase === "running" ||
    run.phase === "paused" ||
    run.phase === "waiting_approval";
  const setupRunner = useMemo(() => {
    if (setup !== undefined) return setup;
    return runtime ? createRuntimeSavvySetupRunner(runtime) : null;
  }, [runtime, setup]);

  return (
    <div
      className={styles.panel}
      data-layout={layout}
      data-engine-available={available ? "true" : "false"}
    >
      <header className={styles.heading}>
        <div>
          <p className={styles.eyebrow}>{t("computer.eyebrow", "Computer use")}</p>
          <h2>{t("computer.title", "Desktop task")}</h2>
        </div>
        <span
          className={styles.engine}
          role="status"
          data-available={available ? "true" : "false"}
        >
          {run.health === null
            ? t("computer.checking", "Checking engine…")
            : available
              ? t("computer.engineReady", "Dirgha Computer Use engine available")
              : t("computer.engineUnavailable", "Dirgha Computer Use engine unavailable")}
        </span>
      </header>

      {run.unavailableReason ? (
        <div className={styles.unavailable} role="alert">
          <p>
            {t(
              "computer.unavailableDetail",
              "Engine unavailable: {{reason}}. Start a task once the bridge is connected.",
              { reason: run.unavailableReason },
            )}
          </p>
          <p>
            {t(
              "computer.unavailableHint",
              "Enable Dirgha Computer Use in Settings → General → Computer use, then install the CLI with pip install dirgha-savvy.",
            )}
          </p>
          {onOpenSettings ? (
            <button type="button" onClick={onOpenSettings}>
              {t("computer.openSettings", "Open Computer use settings")}
            </button>
          ) : null}
        </div>
      ) : null}
      {!available ? (
        <ComputerUseSetup runner={setupRunner} onComplete={() => run.refresh()} />
      ) : null}
      {run.capabilities ? (
        <p className={styles.caps}>
          {t(
            "computer.caps",
            "Task control: {{control}} · Screenshots: {{shots}}",
            {
              control: run.capabilities.taskControl ? "yes" : "no",
              shots: run.capabilities.screenshots ? "yes" : "no",
            },
          )}
        </p>
      ) : null}
      {run.error ? (
        <p className={styles.error} role="alert">
          {run.error}
        </p>
      ) : null}

      <form
        className={styles.startForm}
        onSubmit={(event) => {
          event.preventDefault();
          void run.start();
        }}
      >
        <input
          aria-label={t("computer.intent", "Task intent")}
          value={run.intent}
          onChange={(event) => run.setIntent(event.target.value)}
          placeholder={t("computer.intentPlaceholder", "e.g. File the invoice in the accounting app")}
          disabled={!available || active}
          spellCheck={false}
        />
        <select
          aria-label={t("computer.target", "Target surface")}
          value={run.target}
          onChange={(event) => run.setTarget(event.target.value as SavvyTarget)}
          disabled={!available || active}
        >
          {TARGETS.map((surface) => (
            <option key={surface} value={surface}>
              {surface}
            </option>
          ))}
        </select>
        <button type="submit" disabled={!available || active || run.busy}>
          {t("computer.start", "Start task")}
        </button>
      </form>

      {run.task ? (
        <div
          className={styles.control}
          data-phase={run.phase}
          role="status"
          aria-live="polite"
        >
          <div className={styles.controlText}>
            <strong>{PHASE_LABEL[run.phase as TaskPhase] ?? run.phase}</strong>
            <span>
              {run.task.taskId}
              {run.task.target ? ` · ${run.task.target}` : ""}
            </span>
            <small>{run.task.intent}</small>
            {run.task.currentStep ? <small>{run.task.currentStep}</small> : null}
          </div>
          <div className={styles.controlActions}>
            {run.phase === "running" ? (
              <button type="button" onClick={() => void run.takeOver()} disabled={run.busy}>
                {t("computer.takeOver", "Take over")}
              </button>
            ) : null}
            {active ? (
              <button
                type="button"
                className={styles.stop}
                onClick={() => void run.stop()}
                disabled={run.busy}
              >
                {t("computer.stop", "Stop")}
              </button>
            ) : null}
            <button type="button" onClick={() => void run.refresh()} disabled={run.busy}>
              {t("computer.refresh", "Refresh")}
            </button>
          </div>
        </div>
      ) : null}

      {run.pendingApprovals.length > 0 ? (
        <section
          className={styles.approvals}
          aria-label={t("computer.approvals", "Pending approvals")}
        >
          <h3>{t("computer.approvals", "Pending approvals")}</h3>
          {run.pendingApprovals.map((approval) => (
            <article key={approval.id} className={styles.approval}>
              <header>
                <strong>{approval.action}</strong>
                <span>{approval.risk}</span>
              </header>
              <p>{approval.summary}</p>
              <div className={styles.approvalActions}>
                <button
                  type="button"
                  onClick={() => void run.respond(approval.id, "approve")}
                  disabled={run.busy}
                >
                  {t("computer.approve", "Approve")}
                </button>
                <button
                  type="button"
                  onClick={() => void run.respond(approval.id, "deny")}
                  disabled={run.busy}
                >
                  {t("computer.deny", "Deny")}
                </button>
              </div>
            </article>
          ))}
        </section>
      ) : null}

      <section
        className={styles.events}
        aria-label={t("computer.events", "Task events")}
      >
        <header>
          <h3>{t("computer.events", "Task events")}</h3>
          <span>{run.events.length}</span>
        </header>
        {run.events.length === 0 ? (
          <p className={styles.muted}>
            {t("computer.eventsEmpty", "No events yet.")}
          </p>
        ) : (
          <ol>
            {run.events.map((event) => (
              <li key={event.seq} data-level={event.level}>
                <span className={styles.level}>{event.level}</span>
                <span className={styles.kind}>{event.kind}</span>
                <code>{event.message}</code>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section
        className={styles.artifacts}
        aria-label={t("computer.screenshots", "Task screenshots")}
      >
        <header>
          <h3>{t("computer.screenshots", "Task screenshots")}</h3>
          <button
            type="button"
            onClick={() => void run.capture()}
            disabled={!available || run.busy}
          >
            {t("computer.refreshShots", "Refresh screenshots")}
          </button>
        </header>
        {run.artifacts.length === 0 ? (
          <p className={styles.muted}>
            {t("computer.screenshotsEmpty", "No screenshots captured yet.")}
          </p>
        ) : (
          run.artifacts.map((artifact) => (
            <article key={artifact.id} className={styles.artifact}>
              <header>
                <strong>{artifact.id}</strong>
                <span>
                  {artifact.width}×{artifact.height} · {artifact.bytes} B
                </span>
              </header>
              <img
                src={`data:${artifact.mediaType};base64,${artifact.base64}`}
                alt={t("computer.screenshotAlt", "Computer-use screenshot {{id}}", {
                  id: artifact.id,
                })}
              />
              {artifact.capturedAt ? <small>{artifact.capturedAt}</small> : null}
            </article>
          ))
        )}
      </section>
    </div>
  );
}

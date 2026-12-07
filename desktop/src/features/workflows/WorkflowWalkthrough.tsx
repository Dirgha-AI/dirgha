import { useTranslation } from "react-i18next";

import type { Artifact, WorkflowRun } from "../../generated/app-server";
import { formatTimestamp } from "../execution/itemPresentation";
import { formatBytes } from "../inspector/inspectorFormat";
import type { PlanOutcome } from "./PlanInteraction";
import styles from "./WorkflowWalkthrough.module.css";

interface WorkflowWalkthroughProps {
  workflow: WorkflowRun | null;
  /** Artifacts in state; only those typed-linked to this run are shown. */
  artifacts?: Artifact[];
  /**
   * The plan decision this screen recorded (ux14 screen state). Absent after
   * a reload — the server does not persist it in `WorkflowRun` yet.
   */
  planOutcome?: PlanOutcome | null;
  onOpenArtifact?(artifactId: string): void;
}

const TERMINAL_STATUSES = ["completed", "failed", "cancelled"];

/**
 * A terminal workflow's walkthrough card, composed only from typed
 * `WorkflowRun`/`Artifact` fields. `result` and `checkpoint` are untyped
 * JSON with no desktop reader, so nothing here invents a step narrative
 * from them; absent fields render as absent.
 */
export function WorkflowWalkthrough({
  workflow,
  artifacts = [],
  planOutcome = null,
  onOpenArtifact,
}: WorkflowWalkthroughProps) {
  const { t } = useTranslation();
  if (!workflow || !TERMINAL_STATUSES.includes(workflow.status)) return null;

  const linkedArtifacts = artifacts.filter(
    (artifact) => artifact.workflowRunId === workflow.id,
  );
  const statusText =
    workflow.status === "completed"
      ? t("workflow.walkthrough.statusCompleted", "Status: completed · attempt {{attempt}}", {
          attempt: workflow.attempt,
        })
      : workflow.status === "failed"
        ? t("workflow.walkthrough.statusFailed", "Status: failed · attempt {{attempt}}", {
            attempt: workflow.attempt,
          })
        : t("workflow.walkthrough.statusCancelled", "Status: cancelled · attempt {{attempt}}", {
            attempt: workflow.attempt,
          });
  const planText =
    planOutcome === "proceeded"
      ? t("workflow.plan.proceeded", "Proceeded with this plan")
      : planOutcome === "commented"
        ? t("workflow.plan.commented", "Comment sent")
        : planOutcome === "cancelled"
          ? t("workflow.plan.cancelledOutcome", "Run cancelled")
          : null;

  return (
    <section
      className={styles.card}
      aria-label={t("workflow.walkthrough.title", "Walkthrough")}
      data-status={workflow.status}
    >
      <div className={styles.head}>
        <span className={styles.kicker}>
          {t("workflow.walkthrough.title", "Walkthrough")}
        </span>
        <h3>{statusText}</h3>
      </div>
      <dl className={styles.meta}>
        {workflow.startedAt ? (
          <div>
            <dt>{t("workflow.walkthrough.started", "Started")}</dt>
            <dd>{formatTimestamp(workflow.startedAt)}</dd>
          </div>
        ) : null}
        {workflow.completedAt ? (
          <div>
            <dt>{t("workflow.walkthrough.finished", "Finished")}</dt>
            <dd>{formatTimestamp(workflow.completedAt)}</dd>
          </div>
        ) : null}
        {workflow.currentStage ? (
          <div>
            <dt>{t("workflow.walkthrough.stage", "Stage")}</dt>
            <dd>{workflow.currentStage.replaceAll("_", " ")}</dd>
          </div>
        ) : null}
        {workflow.progressTotal != null ? (
          <div>
            <dt>{t("workflow.walkthrough.progress", "Progress")}</dt>
            <dd>
              {t("workflow.walkthrough.progressValue", "{{current}} / {{total}}", {
                current: workflow.progressCurrent,
                total: workflow.progressTotal,
              })}
            </dd>
          </div>
        ) : null}
        {workflow.errorCode ? (
          <div>
            <dt>{t("workflow.walkthrough.errorCode", "Error code")}</dt>
            <dd>{workflow.errorCode}</dd>
          </div>
        ) : null}
        {planText ? (
          <div>
            <dt>{t("workflow.walkthrough.plan", "Plan")}</dt>
            <dd>{planText}</dd>
          </div>
        ) : null}
      </dl>
      {workflow.errorMessage ? (
        <p className={styles.error}>{workflow.errorMessage}</p>
      ) : null}
      {linkedArtifacts.length ? (
        <div className={styles.artifacts}>
          <h4>{t("workflow.walkthrough.artifacts", "Artifacts")}</h4>
          <ul>
            {linkedArtifacts.map((artifact) => (
              <li key={artifact.id}>
                {onOpenArtifact ? (
                  <button
                    type="button"
                    aria-label={t(
                      "workflow.walkthrough.openArtifact",
                      "Open {{name}} in Artifacts",
                      { name: artifact.name },
                    )}
                    onClick={() => onOpenArtifact(artifact.id)}
                  >
                    <strong>{artifact.name}</strong>
                    <span>
                      {artifact.kind} · {formatBytes(artifact.byteSize)}
                    </span>
                  </button>
                ) : (
                  <span>
                    <strong>{artifact.name}</strong>{" "}
                    <span>
                      {artifact.kind} · {formatBytes(artifact.byteSize)}
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

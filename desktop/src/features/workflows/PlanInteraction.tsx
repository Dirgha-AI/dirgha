import { CheckCircle2, MessageSquare, XCircle } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import styles from "./PlanInteraction.module.css";

/** The plan a waiting Paper2Code workflow puts in front of the user. */
export interface PlanInteractionView {
  id: string;
  title: string;
  description: string;
  planPreview: string | null;
}

export type PlanOutcome = "proceeded" | "commented" | "cancelled";

type PlanAction = "approve" | "modify" | "cancel";

interface PlanInteractionProps {
  workflowRunId: string;
  interaction: PlanInteractionView;
  busy: boolean;
  /**
   * Set once this plan has been decided: by the parent from a successful
   * RPC round-trip or a server-sent workflow update. A decided plan shows
   * its outcome instead of the buttons — never on a guess.
   */
  outcome?: PlanOutcome | null;
  onRespond(
    workflowRunId: string,
    interactionId: string,
    action: PlanAction,
    feedback?: string,
  ): Promise<void>;
  /** Fired only after the respond RPC resolves, so the parent can keep the outcome. */
  onDecided?(outcome: PlanOutcome): void;
}

const outcomeForAction: Record<PlanAction, PlanOutcome> = {
  approve: "proceeded",
  modify: "commented",
  cancel: "cancelled",
};

export function PlanInteraction({
  workflowRunId,
  interaction,
  busy,
  outcome,
  onRespond,
  onDecided,
}: PlanInteractionProps) {
  const { t } = useTranslation();
  const [comment, setComment] = useState("");
  const [inFlight, setInFlight] = useState<PlanAction | null>(null);
  const [failedAction, setFailedAction] = useState<PlanAction | null>(null);
  // A decision this card just completed itself. The parent records the same
  // outcome via onDecided and hands it back as `outcome`; until that render
  // lands, this keeps the buttons from reappearing after a success.
  const [localOutcome, setLocalOutcome] = useState<PlanOutcome | null>(null);

  const decided = outcome ?? localOutcome;
  const sending = busy || inFlight !== null;

  const submit = async (action: PlanAction) => {
    if (decided || inFlight) return;
    const feedback = action === "modify" ? comment.trim() : undefined;
    if (action === "modify" && !feedback) return;
    setInFlight(action);
    setFailedAction(null);
    try {
      await onRespond(workflowRunId, interaction.id, action, feedback);
    } catch {
      // The controller already surfaced the service error globally; here the
      // plan stays untouched and the same decision can be tried again.
      setFailedAction(action);
      setInFlight(null);
      return;
    }
    const settled = outcomeForAction[action];
    setLocalOutcome(settled);
    setComment("");
    setInFlight(null);
    onDecided?.(settled);
  };

  const outcomeText =
    decided === "proceeded"
      ? t("workflow.plan.proceeded", "Proceeded with this plan")
      : decided === "commented"
        ? t("workflow.plan.commented", "Comment sent")
        : t("workflow.plan.cancelledOutcome", "Run cancelled");

  return (
    <section
      className={styles.card}
      aria-label={t("workflow.reviewGate", "Review gate")}
      data-outcome={decided ?? undefined}
    >
      <div className={styles.head}>
        <span className={styles.kicker}>
          {t("workflow.reviewGate", "Review gate")}
        </span>
        <h3>{interaction.title}</h3>
        <p>{interaction.description}</p>
      </div>
      {interaction.planPreview ? <pre>{interaction.planPreview}</pre> : null}
      {decided ? (
        <p className={styles.outcome}>
          {decided === "commented" ? (
            <MessageSquare size={14} aria-hidden="true" />
          ) : decided === "cancelled" ? (
            <XCircle size={14} aria-hidden="true" />
          ) : (
            <CheckCircle2 size={14} aria-hidden="true" />
          )}
          <span>{outcomeText}</span>
        </p>
      ) : (
        <>
          <textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            aria-label={t("workflow.plan.commentLabel", "Comment on this plan")}
            placeholder={t(
              "workflow.plan.commentPlaceholder",
              "Add a comment on this plan…",
            )}
            rows={2}
            disabled={sending}
          />
          {failedAction ? (
            <div className={styles.error}>
              <p role="alert">
                {t(
                  "workflow.plan.error",
                  "Couldn't send that just now. Nothing was changed — try again.",
                )}
              </p>
              <button
                type="button"
                disabled={sending}
                onClick={() => void submit(failedAction)}
              >
                {t("workflow.plan.retry", "Try again")}
              </button>
            </div>
          ) : null}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.danger}
              disabled={sending}
              onClick={() => void submit("cancel")}
            >
              {t("workflow.cancelRun", "Cancel run")}
            </button>
            <button
              type="button"
              disabled={!comment.trim() || sending}
              onClick={() => void submit("modify")}
            >
              {t("workflow.plan.sendComment", "Send comment")}
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={sending}
              onClick={() => void submit("approve")}
            >
              {t("workflow.plan.proceed", "Proceed")}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

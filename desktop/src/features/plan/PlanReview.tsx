/**
 * Review surface for a plan artifact (desktop D9).
 *
 * Shows the plan's steps, lets the reader comment on each one (add, edit,
 * delete), and records an approve or reject decision. Approving enables the
 * continue action; rejecting never does. The layout is chosen from the
 * viewport width so the same DOM is tested at 320, 768 and 1440.
 */

import { CheckCircle2, Circle, ListChecks, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { useMediaQuery } from "../../app/useMediaQuery";
import type { PlanComment, PlanReview as PlanReviewArtifact } from "./planReview.logic";
import styles from "./PlanReview.module.css";

export type PlanReviewLayout = "compact" | "medium" | "wide";

export interface PlanReviewProps {
  review: PlanReviewArtifact;
  /** Approved at the current revision: the continue action may run. */
  canExecute: boolean;
  busy?: boolean;
  onAddComment?(stepId: string, text: string): void;
  onEditComment?(commentId: string, text: string): void;
  onDeleteComment?(commentId: string): void;
  onApprove?(): void;
  onReject?(): void;
  /** Continue the run with the approved plan, when the surface can. */
  onContinue?(): void;
}

const COMPACT_QUERY = "(max-width: 480px)";
const MEDIUM_QUERY = "(max-width: 1024px)";

function decisionText(
  review: PlanReviewArtifact,
  t: (key: string, fallback: string, options?: Record<string, unknown>) => string,
): string {
  switch (review.decision) {
    case "approved":
      return t("plan.decision.approved", "Approved at revision {{revision}}", {
        revision: review.approvedRevision ?? review.revision,
      });
    case "rejected":
      return t("plan.decision.rejected", "Rejected — the run will not continue");
    default:
      return t("plan.decision.pending", "Waiting for review");
  }
}

export function PlanReview({
  review,
  canExecute,
  busy = false,
  onAddComment,
  onEditComment,
  onDeleteComment,
  onApprove,
  onReject,
  onContinue,
}: PlanReviewProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery(COMPACT_QUERY);
  const medium = useMediaQuery(MEDIUM_QUERY);
  const layout: PlanReviewLayout = compact ? "compact" : medium ? "medium" : "wide";
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const pending = review.decision === "pending";
  const commentCount = review.comments.length;

  const commentsFor = (stepId: string): PlanComment[] =>
    review.comments.filter((comment) => comment.stepId === stepId);

  const submitDraft = (stepId: string) => {
    const text = (drafts[stepId] ?? "").trim();
    if (!text) return;
    onAddComment?.(stepId, text);
    setDrafts((current) => ({ ...current, [stepId]: "" }));
  };

  const saveEdit = () => {
    if (!editing) return;
    const text = editing.text.trim();
    if (!text) return;
    onEditComment?.(editing.id, text);
    setEditing(null);
  };

  return (
    <section
      className={styles.root}
      aria-label={t("plan.review.title", "Plan review")}
      data-plan-review="true"
      data-layout={layout}
      data-decision={review.decision}
      data-revision={review.revision}
      data-can-execute={canExecute ? "true" : "false"}
    >
      <header className={styles.header}>
        <span className={styles.heading}>
          <ListChecks size={14} aria-hidden="true" />
          {t("plan.review.title", "Plan review")}
        </span>
        <span className={styles.meta}>
          <span className={styles.revision} data-plan-revision="true">
            {t("plan.review.revision", "Rev {{revision}}", {
              revision: review.revision,
            })}
          </span>
          <span className={styles.counts}>
            {t("plan.review.counts", "{{steps}} steps · {{comments}} comments", {
              steps: review.steps.length,
              comments: commentCount,
            })}
          </span>
        </span>
      </header>

      <p
        className={styles.decision}
        data-plan-decision={review.decision}
        role="status"
        aria-live="polite"
      >
        {decisionText(review, t)}
      </p>

      {review.steps.length === 0 ? (
        <p className={styles.empty}>
          {t("plan.review.empty", "The plan has no steps to review yet.")}
        </p>
      ) : (
        <ol className={styles.steps}>
          {review.steps.map((step, stepIndex) => {
            const comments = commentsFor(step.id);
            return (
              <li
                key={step.id}
                className={styles.step}
                data-plan-review-step={step.id}
                data-status={step.status}
              >
                <div className={styles.stepRow}>
                  <span className={styles.stepIcon} aria-hidden="true">
                    {step.status === "completed" ? (
                      <CheckCircle2 size={14} />
                    ) : (
                      <Circle size={14} />
                    )}
                  </span>
                  <span className={styles.stepText}>{step.text}</span>
                  <span className={styles.stepStatus}>{step.status}</span>
                </div>

                {comments.length > 0 ? (
                  <ul
                    className={styles.comments}
                    aria-label={t("plan.comment.list", "Comments on step {{index}}", {
                      index: stepIndex + 1,
                    })}
                  >
                    {comments.map((comment, commentIndex) => (
                      <li key={comment.id} data-plan-comment={comment.id}>
                        {editing?.id === comment.id ? (
                          <div className={styles.commentEditor}>
                            <input
                              value={editing.text}
                              aria-label={t(
                                "plan.comment.edit",
                                "Edit comment {{index}} on step {{step}}",
                                { index: commentIndex + 1, step: stepIndex + 1 },
                              )}
                              onChange={(event) =>
                                setEditing({ id: comment.id, text: event.target.value })
                              }
                              onKeyDown={(event) => {
                                if (event.key === "Enter") saveEdit();
                                if (event.key === "Escape") setEditing(null);
                              }}
                            />
                            <button
                              type="button"
                              disabled={!editing.text.trim()}
                              onClick={saveEdit}
                            >
                              {t("plan.comment.save", "Save")}
                            </button>
                            <button type="button" onClick={() => setEditing(null)}>
                              {t("plan.comment.cancel", "Cancel")}
                            </button>
                          </div>
                        ) : (
                          <div className={styles.comment}>
                            <p>{comment.text}</p>
                            <span className={styles.commentActions}>
                              <button
                                type="button"
                                aria-label={t(
                                  "plan.comment.editAction",
                                  "Edit comment {{index}} on step {{step}}",
                                  { index: commentIndex + 1, step: stepIndex + 1 },
                                )}
                                onClick={() =>
                                  setEditing({ id: comment.id, text: comment.text })
                                }
                              >
                                <Pencil size={12} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label={t(
                                  "plan.comment.deleteAction",
                                  "Delete comment {{index}} on step {{step}}",
                                  { index: commentIndex + 1, step: stepIndex + 1 },
                                )}
                                onClick={() => onDeleteComment?.(comment.id)}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </span>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}

                <div className={styles.commentComposer}>
                  <input
                    value={drafts[step.id] ?? ""}
                    aria-label={t(
                      "plan.comment.new",
                      "Comment on step {{index}}",
                      { index: stepIndex + 1 },
                    )}
                    placeholder={t("plan.comment.placeholder", "Add a comment…")}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        [step.id]: event.target.value,
                      }))
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter") submitDraft(step.id);
                    }}
                  />
                  <button
                    type="button"
                    aria-label={t(
                      "plan.comment.add",
                      "Add comment to step {{index}}",
                      { index: stepIndex + 1 },
                    )}
                    disabled={!(drafts[step.id] ?? "").trim()}
                    onClick={() => submitDraft(step.id)}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <p className={styles.gateNote} data-plan-gate-note={review.decision}>
        {review.decision === "rejected"
          ? t(
              "plan.gate.rejected",
              "Rejected: write and command calls stay blocked for this Turn.",
            )
          : canExecute
            ? t(
                "plan.gate.approved",
                "Approved: write and command calls may now run.",
              )
            : t(
                "plan.gate.pending",
                "Write and command calls are paused until this plan is approved.",
              )}
      </p>

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.reject}
          data-plan-action="reject"
          disabled={busy || !pending}
          onClick={onReject}
        >
          <X size={13} aria-hidden="true" />
          {t("plan.action.reject", "Reject plan")}
        </button>
        <button
          type="button"
          className={styles.approve}
          data-plan-action="approve"
          disabled={busy || !pending || review.steps.length === 0}
          onClick={onApprove}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          {t("plan.action.approve", "Approve plan")}
        </button>
        {onContinue ? (
          <button
            type="button"
            className={styles.continue}
            data-plan-action="continue"
            disabled={busy || !canExecute}
            onClick={onContinue}
          >
            {t("plan.action.continue", "Continue with approved plan")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

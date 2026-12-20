import {
  ArrowDown,
  ArrowUp,
  Check,
  Circle,
  ListChecks,
  LoaderCircle,
  Plus,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { TurnPlanState } from "../../app/workspaceState";
import type { PlanStepStatus } from "../../generated/app-server";
import { PlanReview } from "../plan/PlanReview";
import type { PlanReviewController } from "../plan/usePlanReview";
import { ReceiptBadge, VerdictBadge } from "../governance/VerdictBadge";
import {
  MISSING_RECEIPT,
  type StepGovernance,
} from "../governance/verdict";
import {
  addPlanStep,
  editPlanStep,
  isPlanDraftDirty,
  movePlanStep,
  planDraftSignature,
  removePlanStep,
  seedPlanDraft,
  type PlanDraftStep,
} from "./planDraft";
import styles from "./EditablePlan.module.css";

function StepIcon({ status }: { status: PlanStepStatus }) {
  const props = { size: 14, strokeWidth: 1.9, "aria-hidden": true };
  switch (status) {
    case "completed":
      return <Check {...props} />;
    case "in_progress":
      return <LoaderCircle {...props} className={styles.spinning} />;
    default:
      return <Circle {...props} />;
  }
}

/**
 * The gate decision attached to a plan as a whole: the verdict word and the
 * receipt state, in the same chips a tool step carries (T-237). A plan whose
 * Turn recorded no verdict says so — "not recorded" and "no receipt" — rather
 * than borrowing an allow the gate never gave.
 */
export function PlanGateRow({
  governance,
}: {
  governance: StepGovernance | null;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.gateRow} data-plan-gate="true">
      <span className={styles.gateLabel}>
        {t("thread.plan.gate", "Gate")}
      </span>
      {governance?.verdict ? (
        <VerdictBadge verdict={governance.verdict} />
      ) : (
        <span className={styles.unrecorded} data-unrecorded="true">
          {t("governance.verdict.none", "not recorded")}
        </span>
      )}
      <ReceiptBadge receipt={governance?.receipt ?? MISSING_RECEIPT} />
    </div>
  );
}

interface EditablePlanProps {
  plan: TurnPlanState;
  /** The gate decision for this plan's Turn, from `turnGovernance`. */
  governance?: StepGovernance | null;
  /** Plan-mode review of this plan, when the Turn runs in plan mode. */
  review?: PlanReviewController | null;
}

/**
 * A Turn's plan as an editable list (T-243): add, edit, remove and reorder
 * steps. There is no plan-edit RPC in the runtime contract, so every edit
 * stays in this local draft and the surface says so — "Draft — not sent" —
 * instead of implying the service took the change. While the draft is
 * untouched it follows live plan updates; once edited, local edits win and
 * are never silently overwritten by the next update.
 */
export function EditablePlan({ plan, governance = null, review = null }: EditablePlanProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLElement | null>(null);
  const nextIdRef = useRef(plan.steps.length);
  const [seeded, setSeeded] = useState<PlanDraftStep[]>(() =>
    seedPlanDraft(plan),
  );
  const [draft, setDraft] = useState<PlanDraftStep[]>(() => seeded);
  const [focusId, setFocusId] = useState<string | null>(null);

  // Adopt a live plan update only while the draft is untouched: a reader who
  // has started editing keeps their edits, and the seeded signature stays
  // behind so the draft reads dirty against what the service last sent.
  const liveSignature = planDraftSignature(seedPlanDraft(plan));
  if (
    liveSignature !== planDraftSignature(seeded) &&
    !isPlanDraftDirty(seeded, draft)
  ) {
    const nextSeeded = seedPlanDraft(plan);
    setSeeded(nextSeeded);
    setDraft(nextSeeded);
  }
  const dirty = isPlanDraftDirty(seeded, draft);

  useEffect(() => {
    if (!focusId || !rootRef.current) return;
    rootRef.current
      .querySelector<HTMLInputElement>(
        `[data-plan-step-input="${focusId}"]`,
      )
      ?.focus();
    setFocusId(null);
  }, [focusId, draft]);

  const addStep = () => {
    const id = `${plan.turnId}:draft-${nextIdRef.current}`;
    nextIdRef.current += 1;
    setDraft((current) =>
      addPlanStep(current, { id, text: "", status: "pending" }),
    );
    setFocusId(id);
  };

  return (
    <section
      className={styles.root}
      aria-label={t("thread.plan.title", "Execution plan")}
      data-plan-editor="true"
      data-draft-dirty={dirty || undefined}
      ref={rootRef}
    >
      <header>
        <span>
          <ListChecks size={14} aria-hidden="true" />
          {t("thread.plan.title", "Execution plan")}
        </span>
        <span className={styles.headerMeta}>
          <span
            className={styles.draftLabel}
            data-plan-draft-label="true"
            title={t(
              "thread.plan.draftTitle",
              "Edits here are a local draft. The runtime has no plan-edit request, so they are not sent.",
            )}
          >
            {t("thread.plan.draftNotSent", "Draft — not sent")}
          </span>
          <small>
            {draft.filter((step) => step.status === "completed").length}/
            {draft.length}
          </small>
        </span>
      </header>
      {plan.explanation ? (
        <p className={styles.explanation}>{plan.explanation}</p>
      ) : null}
      <PlanGateRow governance={governance} />
      {draft.length > 0 ? (
        <ol className={styles.steps}>
          {draft.map((step, index) => (
            <li
              key={step.id}
              data-status={step.status}
              data-plan-step={step.id}
              aria-current={step.status === "in_progress" ? "step" : undefined}
            >
              <span className={styles.stepIcon}>
                <StepIcon status={step.status} />
              </span>
              <input
                className={styles.stepInput}
                type="text"
                value={step.text}
                data-plan-step-input={step.id}
                aria-label={t("thread.plan.stepText", "Step {{index}} text", {
                  index: index + 1,
                })}
                placeholder={t("thread.plan.stepPlaceholder", "Step text…")}
                onChange={(event) =>
                  setDraft((current) =>
                    editPlanStep(current, step.id, event.target.value),
                  )
                }
              />
              <span className={styles.stepActions}>
                <button
                  type="button"
                  aria-label={t("thread.plan.moveUp", "Move step {{index}} up", {
                    index: index + 1,
                  })}
                  title={t("thread.plan.moveUp", "Move step {{index}} up", {
                    index: index + 1,
                  })}
                  disabled={index === 0}
                  onClick={() =>
                    setDraft((current) => movePlanStep(current, step.id, -1))
                  }
                >
                  <ArrowUp size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={t(
                    "thread.plan.moveDown",
                    "Move step {{index}} down",
                    { index: index + 1 },
                  )}
                  title={t("thread.plan.moveDown", "Move step {{index}} down", {
                    index: index + 1,
                  })}
                  disabled={index === draft.length - 1}
                  onClick={() =>
                    setDraft((current) => movePlanStep(current, step.id, 1))
                  }
                >
                  <ArrowDown size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={t(
                    "thread.plan.removeStep",
                    "Remove step {{index}}",
                    { index: index + 1 },
                  )}
                  title={t("thread.plan.removeStep", "Remove step {{index}}", {
                    index: index + 1,
                  })}
                  onClick={() =>
                    setDraft((current) => removePlanStep(current, step.id))
                  }
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className={styles.empty}>
          {t("thread.plan.empty", "No steps yet. Add one below.")}
        </p>
      )}
      <button type="button" className={styles.addButton} onClick={addStep}>
        <Plus size={14} aria-hidden="true" />
        {t("thread.plan.addStep", "Add step")}
      </button>
      {review ? (
        <PlanReview
          review={review.review}
          canExecute={review.canExecute}
          onAddComment={review.addComment}
          onEditComment={review.editComment}
          onDeleteComment={review.deleteComment}
          onApprove={review.approve}
          onReject={review.reject}
        />
      ) : null}
    </section>
  );
}

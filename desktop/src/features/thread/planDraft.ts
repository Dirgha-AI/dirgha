/**
 * The editable draft of a Turn plan (T-243).
 *
 * The runtime contract has no plan-edit RPC: `turn.plan.updated` flows from
 * the service to the UI, and nothing carries an edited plan back. These pure
 * operations therefore only ever reshape local draft state — `EditablePlan`
 * labels that honestly instead of pretending the runtime accepted the edits.
 * Keeping the operations pure makes the draft rules unit-testable without a
 * render: an unknown id changes nothing, and a move at either end is a no-op
 * that returns the same array.
 */

import type { PlanStepStatus } from "../../generated/app-server";

/** One step of the local plan draft, with the id its row keeps while edited. */
export interface PlanDraftStep {
  id: string;
  text: string;
  status: PlanStepStatus;
}

/** The slice of a structured Turn plan the draft is seeded from. */
export interface PlanDraftSource {
  turnId: string;
  steps: readonly { step: string; status: PlanStepStatus }[];
}

/** A draft seeded from the plan the Turn produced, ids stable per position. */
export function seedPlanDraft(plan: PlanDraftSource): PlanDraftStep[] {
  return plan.steps.map((step, index) => ({
    id: `${plan.turnId}:${index}`,
    text: step.step,
    status: step.status,
  }));
}

/**
 * Order, status and text of a draft as one comparable string. Two drafts
 * with the same signature hold the same plan; ids deliberately do not count.
 */
export function planDraftSignature(steps: readonly PlanDraftStep[]): string {
  return steps.map((step) => `${step.status}:${step.text}`).join("\n");
}

/** Whether the draft still holds exactly the plan it was seeded from. */
export function isPlanDraftDirty(
  seeded: readonly PlanDraftStep[],
  draft: readonly PlanDraftStep[],
): boolean {
  return planDraftSignature(seeded) !== planDraftSignature(draft);
}

/** The draft with one step's text replaced; other steps keep identity. */
export function editPlanStep(
  draft: readonly PlanDraftStep[],
  id: string,
  text: string,
): PlanDraftStep[] {
  return draft.map((step) => (step.id === id ? { ...step, text } : step));
}

/** The draft with a new step appended (the caller supplies its id). */
export function addPlanStep(
  draft: readonly PlanDraftStep[],
  step: PlanDraftStep,
): PlanDraftStep[] {
  return [...draft, step];
}

/** The draft without one step; an unknown id leaves it untouched. */
export function removePlanStep(
  draft: readonly PlanDraftStep[],
  id: string,
): PlanDraftStep[] {
  if (!draft.some((step) => step.id === id)) return [...draft];
  return draft.filter((step) => step.id !== id);
}

/**
 * The draft with one step swapped with its neighbour. Moving the first step
 * up, the last step down, or an unknown id returns the draft itself.
 */
export function movePlanStep(
  draft: readonly PlanDraftStep[],
  id: string,
  direction: -1 | 1,
): PlanDraftStep[] {
  const index = draft.findIndex((step) => step.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= draft.length) return [...draft];
  const next = [...draft];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

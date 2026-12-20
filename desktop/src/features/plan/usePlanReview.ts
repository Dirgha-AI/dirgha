/**
 * The live plan review of one Turn (desktop D9).
 *
 * Seeds a review from the Turn's structured plan, follows live plan updates,
 * and keeps it in local storage so comments and the approve/reject decision
 * survive a reload. Only plan-mode Turns with a plan get a controller; the
 * returned gate is what the tool-call path asks before a write may run.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { TurnPlanState } from "../../app/workspaceState";
import {
  addPlanComment,
  approvePlanReview,
  canExecutePlan,
  deletePlanComment,
  editPlanComment,
  evaluatePlanGate,
  rejectPlanReview,
  seedPlanReview,
  syncPlanReview,
  type PlanGateDecision,
  type PlanReview,
  type ToolCallLike,
} from "./planReview.logic";
import {
  browserPlanReviewStorage,
  loadPlanReview,
  savePlanReview,
  type PlanReviewStorage,
} from "./planReviewStore";

export interface PlanReviewController {
  review: PlanReview;
  /** Approved at the current revision: execution may continue. */
  canExecute: boolean;
  /** The gate decision for one tool call of this Turn. */
  gate(call: ToolCallLike): PlanGateDecision;
  addComment(stepId: string, text: string): void;
  editComment(commentId: string, text: string): void;
  deleteComment(commentId: string): void;
  approve(): void;
  reject(): void;
}

export interface UsePlanReviewOptions {
  plan: TurnPlanState | null;
  /** Plan mode only: no review, no gate and no writes elsewhere. */
  enabled?: boolean;
  storage?: PlanReviewStorage | null;
  now?: () => string;
  newCommentId?: () => string;
}

const defaultNow = () => new Date().toISOString();

let fallbackCommentId = 0;

function defaultCommentId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `comment-${uuid}`;
  fallbackCommentId += 1;
  return `comment-${Date.now().toString(36)}-${fallbackCommentId}`;
}

function planSignature(plan: TurnPlanState): string {
  return plan.steps.map((step) => `${step.status}:${step.step}`).join("\n");
}

export function usePlanReview({
  plan,
  enabled = true,
  storage,
  now = defaultNow,
  newCommentId = defaultCommentId,
}: UsePlanReviewOptions): PlanReviewController | null {
  const store = storage === undefined ? browserPlanReviewStorage() : storage;
  const [review, setReview] = useState<PlanReview | null>(() => {
    if (!enabled || !plan) return null;
    const at = now();
    const persisted = loadPlanReview(store, plan.turnId);
    const base = persisted ?? seedPlanReview(plan.turnId, plan.steps, at);
    return syncPlanReview(base, plan.steps, at);
  });

  // Follow the live plan. A changed plan moves to a new revision, which drops
  // any approval the old plan carried; a reloaded or re-enabled surface
  // adopts what was persisted for this Turn.
  const signatureRef = useRef(plan ? planSignature(plan) : null);
  const turnRef = useRef(plan?.turnId ?? null);
  if (enabled && plan) {
    const signature = planSignature(plan);
    if (!review || signature !== signatureRef.current || plan.turnId !== turnRef.current) {
      signatureRef.current = signature;
      turnRef.current = plan.turnId;
      const at = now();
      const persisted =
        review && review.turnId === plan.turnId
          ? review
          : loadPlanReview(store, plan.turnId);
      const base = persisted ?? seedPlanReview(plan.turnId, plan.steps, at);
      setReview(syncPlanReview(base, plan.steps, at));
    }
  }

  useEffect(() => {
    if (!enabled || !review) return;
    savePlanReview(store, review);
  }, [enabled, review, store]);

  const addComment = useCallback(
    (stepId: string, text: string) => {
      const id = newCommentId();
      const at = now();
      setReview((current) =>
        current ? addPlanComment(current, stepId, text, at, id) : current,
      );
    },
    [newCommentId, now],
  );

  const editComment = useCallback(
    (commentId: string, text: string) => {
      const at = now();
      setReview((current) =>
        current ? editPlanComment(current, commentId, text, at) : current,
      );
    },
    [now],
  );

  const deleteComment = useCallback(
    (commentId: string) => {
      const at = now();
      setReview((current) =>
        current ? deletePlanComment(current, commentId, at) : current,
      );
    },
    [now],
  );

  const approve = useCallback(() => {
    const at = now();
    setReview((current) =>
      current ? approvePlanReview(current, at) : current,
    );
  }, [now]);

  const reject = useCallback(() => {
    const at = now();
    setReview((current) =>
      current ? rejectPlanReview(current, at) : current,
    );
  }, [now]);

  const turnId = review?.turnId ?? plan?.turnId ?? "";
  const gate = useCallback(
    (call: ToolCallLike) =>
      evaluatePlanGate({ planMode: true, turnId, review, call }),
    [review, turnId],
  );

  return useMemo(() => {
    if (!enabled || !plan || !review) return null;
    return {
      review,
      canExecute: canExecutePlan(review),
      gate,
      addComment,
      editComment,
      deleteComment,
      approve,
      reject,
    };
  }, [
    addComment,
    approve,
    deleteComment,
    editComment,
    enabled,
    gate,
    plan,
    reject,
    review,
  ]);
}

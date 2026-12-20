/**
 * Plan-mode review artifact (desktop D9).
 *
 * In plan mode the agent produces a structured plan instead of executing it.
 * The plan is a review artifact: the reader comments on steps, then approves
 * or rejects it. Nothing here executes a tool by itself. `evaluatePlanGate`
 * is the one decision every tool call goes through, and `executeGatedToolCall`
 * is the only place a gated call runs: it runs the call when, and only when,
 * the gate allows it.
 *
 * The gate fails closed. A tool name it does not know is a write, a plan that
 * has changed since it was approved is stale even if the approval flag is
 * still set, and an approval is bound to one Turn and one revision. A reader
 * cannot approve a plan and then smuggle a different one past the gate.
 */

import type { PlanStepStatus, Turn } from "../../generated/app-server";

export type PlanDecision = "approved" | "pending" | "rejected";

/** One review note on one plan step. */
export interface PlanComment {
  id: string;
  stepId: string;
  text: string;
  createdAt: string;
  editedAt: string | null;
}

/** One step of the reviewed plan, with the id its comments attach to. */
export interface PlanReviewStep {
  id: string;
  text: string;
  status: PlanStepStatus;
}

/** The review artifact for one Turn's plan. */
export interface PlanReview {
  turnId: string;
  /** Bumped whenever the plan itself changes; an approval covers one revision. */
  revision: number;
  steps: PlanReviewStep[];
  comments: PlanComment[];
  decision: PlanDecision;
  decidedAt: string | null;
  /** The revision the approval was granted for, or null. */
  approvedRevision: number | null;
  createdAt: string;
  updatedAt: string;
}

/** The slice of a structured Turn plan a review is seeded from. */
export interface PlanStepSource {
  step: string;
  status: PlanStepStatus;
}

/** Stable id of a plan step: the Turn plus its position in the plan. */
export function planStepId(turnId: string, index: number): string {
  return `${turnId}:${index}`;
}

function samePlanSteps(
  left: readonly PlanReviewStep[],
  right: readonly PlanReviewStep[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (step, index) =>
        step.id === right[index].id &&
        step.text === right[index].text &&
        step.status === right[index].status,
    )
  );
}

function reviewSteps(
  turnId: string,
  steps: readonly PlanStepSource[],
): PlanReviewStep[] {
  return steps.map((step, index) => ({
    id: planStepId(turnId, index),
    text: step.step,
    status: step.status,
  }));
}

/** A fresh review for a plan: revision 1, no comments, awaiting a decision. */
export function seedPlanReview(
  turnId: string,
  steps: readonly PlanStepSource[],
  at: string,
): PlanReview {
  return {
    turnId,
    revision: 1,
    steps: reviewSteps(turnId, steps),
    comments: [],
    decision: "pending",
    decidedAt: null,
    approvedRevision: null,
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * Follow a live plan update. If the steps are unchanged the same review is
 * returned. If they changed, the review moves to the next revision, keeps
 * only the comments whose step still exists, and drops any decision: an
 * approval of the old plan never covers the new one.
 */
export function syncPlanReview(
  review: PlanReview,
  steps: readonly PlanStepSource[],
  at: string,
): PlanReview {
  const nextSteps = reviewSteps(review.turnId, steps);
  if (samePlanSteps(review.steps, nextSteps)) return review;
  const stepIds = new Set(nextSteps.map((step) => step.id));
  return {
    ...review,
    revision: review.revision + 1,
    steps: nextSteps,
    comments: review.comments.filter((comment) =>
      stepIds.has(comment.stepId),
    ),
    decision: "pending",
    decidedAt: null,
    approvedRevision: null,
    updatedAt: at,
  };
}

/**
 * Add a comment to a step. An empty comment, an unknown step or a reused id
 * changes nothing.
 */
export function addPlanComment(
  review: PlanReview,
  stepId: string,
  text: string,
  at: string,
  id: string,
): PlanReview {
  const trimmed = text.trim();
  if (!trimmed) return review;
  if (!review.steps.some((step) => step.id === stepId)) return review;
  if (review.comments.some((comment) => comment.id === id)) return review;
  return {
    ...review,
    comments: [
      ...review.comments,
      { id, stepId, text: trimmed, createdAt: at, editedAt: null },
    ],
    updatedAt: at,
  };
}

/** Edit a comment's text. Empty text is not an edit; delete is explicit. */
export function editPlanComment(
  review: PlanReview,
  commentId: string,
  text: string,
  at: string,
): PlanReview {
  const trimmed = text.trim();
  if (!trimmed) return review;
  const current = review.comments.find((comment) => comment.id === commentId);
  if (!current || current.text === trimmed) return review;
  return {
    ...review,
    comments: review.comments.map((comment) =>
      comment.id === commentId
        ? { ...comment, text: trimmed, editedAt: at }
        : comment,
    ),
    updatedAt: at,
  };
}

/** Remove a comment. An unknown id changes nothing. */
export function deletePlanComment(
  review: PlanReview,
  commentId: string,
  at: string,
): PlanReview {
  if (!review.comments.some((comment) => comment.id === commentId)) {
    return review;
  }
  return {
    ...review,
    comments: review.comments.filter((comment) => comment.id !== commentId),
    updatedAt: at,
  };
}

/** Approve the plan at its current revision. Only a pending plan decides. */
export function approvePlanReview(review: PlanReview, at: string): PlanReview {
  if (review.decision !== "pending" || review.steps.length === 0) return review;
  return {
    ...review,
    decision: "approved",
    decidedAt: at,
    approvedRevision: review.revision,
    updatedAt: at,
  };
}

/** Reject the plan: the gate blocks from here on. Only a pending plan decides. */
export function rejectPlanReview(review: PlanReview, at: string): PlanReview {
  if (review.decision !== "pending") return review;
  return {
    ...review,
    decision: "rejected",
    decidedAt: at,
    approvedRevision: null,
    updatedAt: at,
  };
}

/**
 * Whether the review allows execution right now: approved, for this exact
 * revision, with at least one non-empty step.
 */
export function canExecutePlan(review: PlanReview): boolean {
  return (
    review.decision === "approved" &&
    review.approvedRevision !== null &&
    review.approvedRevision === review.revision &&
    review.steps.length > 0 &&
    review.steps.every((step) => step.text.trim().length > 0)
  );
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export type ToolCallKind = "read" | "write";

export interface ToolCallLike {
  name: string;
  input?: unknown;
}

/**
 * Tools that only read. The names match the plan-mode preamble in the agent
 * core: these are allowed in plan mode. Everything else, including every
 * unknown name, is treated as a write.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set<string>([
  "read_file",
  "search_grep",
  "search_glob",
  "fs_ls",
  "git_status",
]);

/** Tools with side effects, kept in step with the core's write set. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set<string>([
  "fs_write",
  "fs_edit",
  "shell",
  "git",
  "checkpoint",
  "cron",
]);

/** Browser actions that only read the page. */
const READ_ONLY_BROWSER_ACTIONS: ReadonlySet<string> = new Set<string>([
  "content",
  "close",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read or write. The browser is read-only for `content`/`close` and a write
 * for every other action. An unknown tool is a write: the gate's allowlist is
 * the read set, never a deny-list of things known to be dangerous.
 */
export function classifyToolCall(call: ToolCallLike): ToolCallKind {
  const name = typeof call?.name === "string" ? call.name : "";
  if (name === "browser") {
    const action = isRecord(call.input) ? call.input.action : undefined;
    return typeof action === "string" && READ_ONLY_BROWSER_ACTIONS.has(action)
      ? "read"
      : "write";
  }
  if (READ_ONLY_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  return "write";
}

export type PlanGateAction = "allow" | "block" | "pause";

export type PlanGateCode =
  | "not_plan_mode"
  | "read_only_tool"
  | "plan_required"
  | "plan_pending"
  | "plan_rejected"
  | "plan_turn_mismatch"
  | "plan_stale_approval"
  | "plan_approved";

export interface PlanGateDecision {
  action: PlanGateAction;
  code: PlanGateCode;
  reason: string | null;
}

export interface PlanGateInput {
  /** Whether the Turn runs in plan mode. */
  planMode: boolean;
  /** The Turn the call belongs to. */
  turnId: string;
  /** The Turn's review artifact, if one exists yet. */
  review: PlanReview | null | undefined;
  call: ToolCallLike;
}

function allow(code: PlanGateCode): PlanGateDecision {
  return { action: "allow", code, reason: null };
}

function hold(
  action: "block" | "pause",
  code: PlanGateCode,
  reason: string,
): PlanGateDecision {
  return { action, code, reason };
}

/**
 * Decide one tool call. Read-only calls pass in plan mode; a write or exec
 * call pauses until a plan is approved, and is blocked when the plan was
 * rejected, belongs to another Turn, or changed after it was approved.
 */
export function evaluatePlanGate(input: PlanGateInput): PlanGateDecision {
  if (!input.planMode) return allow("not_plan_mode");
  if (classifyToolCall(input.call) === "read") return allow("read_only_tool");
  const { review } = input;
  if (!review) {
    return hold(
      "pause",
      "plan_required",
      "Plan mode: the agent must publish a plan before this call can run.",
    );
  }
  if (review.turnId !== input.turnId) {
    return hold(
      "block",
      "plan_turn_mismatch",
      "The plan belongs to another Turn; it cannot authorize this call.",
    );
  }
  if (review.decision === "rejected") {
    return hold(
      "block",
      "plan_rejected",
      "The plan was rejected. This call will not run.",
    );
  }
  if (review.decision === "pending") {
    return hold(
      "pause",
      "plan_pending",
      "Plan mode: approve the plan before this call can run.",
    );
  }
  if (!canExecutePlan(review)) {
    return hold(
      "block",
      "plan_stale_approval",
      "The plan changed after it was approved; review it again.",
    );
  }
  return allow("plan_approved");
}

export type GatedExecution<Value> =
  | { status: "executed"; value: Value }
  | { status: "paused"; decision: PlanGateDecision }
  | { status: "blocked"; decision: PlanGateDecision };

/**
 * The tool-call path: run `execute` only when the gate allows the call.
 * A paused or blocked call returns without executing anything, so a plan
 * that is not approved can never produce a side effect.
 */
export async function executeGatedToolCall<Value>(
  input: PlanGateInput,
  execute: () => Promise<Value> | Value,
): Promise<GatedExecution<Value>> {
  const decision = evaluatePlanGate({ ...input, call: input.call ?? { name: "" } });
  if (decision.action === "pause") return { status: "paused", decision };
  if (decision.action === "block") return { status: "blocked", decision };
  return { status: "executed", value: await execute() };
}

// ---------------------------------------------------------------------------
// Persistence format
// ---------------------------------------------------------------------------

const SCHEMA_VERSION = 1;

const STEP_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "completed",
]);

const DECISIONS: ReadonlySet<string> = new Set([
  "approved",
  "pending",
  "rejected",
]);

/** Serialize a review for local persistence. */
export function serializePlanReview(review: PlanReview): string {
  return JSON.stringify({ schemaVersion: SCHEMA_VERSION, review });
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseReview(value: unknown): PlanReview | null {
  if (!isRecord(value)) return null;
  if (typeof value.turnId !== "string" || !value.turnId) return null;
  if (
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  ) {
    return null;
  }
  if (!validTimestamp(value.createdAt) || !validTimestamp(value.updatedAt)) {
    return null;
  }
  if (typeof value.decision !== "string" || !DECISIONS.has(value.decision)) {
    return null;
  }
  if (value.decidedAt !== null && !validTimestamp(value.decidedAt)) return null;
  if (
    value.approvedRevision !== null &&
    (typeof value.approvedRevision !== "number" ||
      !Number.isSafeInteger(value.approvedRevision) ||
      value.approvedRevision < 1)
  ) {
    return null;
  }

  if (!Array.isArray(value.steps)) return null;
  const stepIds = new Set<string>();
  const steps: PlanReviewStep[] = [];
  for (const candidate of value.steps) {
    if (!isRecord(candidate)) return null;
    if (typeof candidate.id !== "string" || !candidate.id) return null;
    if (stepIds.has(candidate.id)) return null;
    if (typeof candidate.text !== "string") return null;
    if (
      typeof candidate.status !== "string" ||
      !STEP_STATUSES.has(candidate.status)
    ) {
      return null;
    }
    stepIds.add(candidate.id);
    steps.push({
      id: candidate.id,
      text: candidate.text,
      status: candidate.status as PlanStepStatus,
    });
  }

  if (!Array.isArray(value.comments)) return null;
  const commentIds = new Set<string>();
  const comments: PlanComment[] = [];
  for (const candidate of value.comments) {
    if (!isRecord(candidate)) return null;
    if (typeof candidate.id !== "string" || !candidate.id) return null;
    if (commentIds.has(candidate.id)) return null;
    if (typeof candidate.stepId !== "string" || !stepIds.has(candidate.stepId)) {
      return null;
    }
    if (typeof candidate.text !== "string" || !candidate.text.trim()) return null;
    if (!validTimestamp(candidate.createdAt)) return null;
    if (candidate.editedAt !== null && !validTimestamp(candidate.editedAt)) {
      return null;
    }
    commentIds.add(candidate.id);
    comments.push({
      id: candidate.id,
      stepId: candidate.stepId,
      text: candidate.text,
      createdAt: candidate.createdAt,
      editedAt: candidate.editedAt,
    });
  }

  const review: PlanReview = {
    turnId: value.turnId,
    revision: value.revision,
    steps,
    comments,
    decision: value.decision as PlanDecision,
    decidedAt: value.decidedAt,
    approvedRevision: value.approvedRevision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };

  // A stored approval that does not line up with this exact revision is not
  // an approval: load it as pending rather than trusting the flag.
  if (
    review.decision === "approved" &&
    (review.approvedRevision !== review.revision || !canExecutePlan(review))
  ) {
    return {
      ...review,
      decision: "pending",
      decidedAt: null,
      approvedRevision: null,
    };
  }
  if (review.decision !== "approved" && review.approvedRevision !== null) {
    return {
      ...review,
      approvedRevision: null,
      decidedAt: null,
    };
  }
  return review;
}

/**
 * Parse a persisted review. Malformed JSON, an unknown schema, or any field
 * of the wrong shape loads as `null` (no review); a tampered approval loads
 * as pending. The caller never gets a review it did not validate.
 */
export function parsePlanReview(raw: string | null | undefined): PlanReview | null {
  if (typeof raw !== "string" || !raw) return null;
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(document) || document.schemaVersion !== SCHEMA_VERSION) {
    return null;
  }
  return parseReview(document.review);
}

/**
 * Whether the Turn runs in plan mode. The current access preset `read_only`
 * is the product surface for the legacy `plan` permission mode (the
 * `/permission plan` command maps to it), and an explicit `plan` mode is
 * honoured for Turns recorded before the preset migration.
 */
export function isPlanModeTurn(turn: Turn | null | undefined): boolean {
  if (!turn) return false;
  if (turn.executionPermissionMode === "plan") return true;
  return turn.executionSecurityProfile?.accessPreset === "read_only";
}

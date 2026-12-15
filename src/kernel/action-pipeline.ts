/**
 * Standalone governed-action adapter for the Dirgha module host.
 *
 * The adapter snapshots and freezes caller input, asks the module host for a
 * composed decision, executes at most once when authorized, and always runs
 * afterAction after an execution attempt. It returns unsigned decision-receipt
 * inputs only; receipt creation and signing belong to the evidence ledger.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
} from "../safety/lokahi-crypto.js";
import {
  validateActionContext,
  type ActionContext,
  type ActionResult,
  type AfterActionResult,
  type BeforeActionResult,
  type Decision,
  type EvidenceReference,
  type ModuleEvaluation,
  type ModuleFailure,
  type ModuleHost,
} from "../modules/index.js";
import type { ToolResult } from "./types.js";

/** Approval input for an ESCALATE decision. */
export interface ActionApproval {
  /** Digest returned by computeActionDigest for the exact action. */
  readonly actionDigest: string;
  /** ISO-8601 timestamp. The approval is valid only while this is in the future. */
  readonly expiresAt: string;
  readonly [key: string]: unknown;
}

export type ActionExecutionResult = ToolResult | ActionResult;

/** Executes the exact frozen action snapshot authorized by the module host. */
export type ActionExecutionCallback = (
  context: Readonly<ActionContext>,
) => ActionExecutionResult | Promise<ActionExecutionResult>;

/** Unsigned inputs accepted by the canonical decision-receipt builder. */
export interface DecisionReceiptInputs {
  readonly actionId: string;
  readonly actionDigest: string;
  readonly decision: Decision;
  readonly reasonCode: string;
  readonly policy: {
    readonly id: string;
    readonly digest: string;
  };
  readonly approvals: readonly unknown[];
  readonly obligations: readonly unknown[];
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly outcomeRef: EvidenceReference | null;
  readonly issuedAt: string;
}

export type ActionPipelineFailureCode =
  | "INVALID_ACTION_CONTEXT"
  | "ACTION_DIGEST_FAILED"
  | "APPROVAL_REQUIRED"
  | "INVALID_APPROVAL"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_DIGEST_MISMATCH"
  | "EXECUTION_THREW"
  | "INVALID_EXECUTION_RESULT";

interface PipelineFailure {
  readonly module: null;
  readonly operation: "intake" | "approval" | "execution";
  readonly code: ActionPipelineFailureCode;
  readonly message: string;
  readonly durationMs?: number;
}

export type ActionPipelineFailure = ModuleFailure | PipelineFailure;

export interface GovernedActionResult {
  readonly actionDigest: string | null;
  readonly decision: Decision;
  readonly reason: string;
  readonly reasonCode: string;
  readonly evaluations: readonly ModuleEvaluation[];
  /** Policy/intake/approval/execution failures. Evidence failures live in afterAction. */
  readonly failures: readonly ActionPipelineFailure[];
  readonly outcome: ActionResult;
  readonly afterAction: AfterActionResult | null;
  readonly receiptInputs: DecisionReceiptInputs | null;
}

export type ActionContextInput = Omit<ActionContext, "schema" | "timestamp" | "approvals"> & {
  readonly schema?: ActionContext["schema"];
  readonly timestamp?: string;
  readonly approvals?: readonly unknown[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 1_000 ? `${message.slice(0, 997)}...` : message;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null) return value;
  const object = value as object;
  if (seen.has(object)) return value;
  seen.add(object);
  Object.freeze(object);
  for (const key of Object.keys(object)) {
    deepFreeze((object as Record<string, unknown>)[key], seen);
  }
  return value;
}

function snapshot<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

/**
 * Build and validate an ActionContext without retaining caller-owned objects.
 * Defaults are limited to the contract's schema, issuance timestamp and empty
 * approval list; all policy-relevant fields must be supplied by the caller.
 */
export function buildActionContext(input: ActionContextInput): ActionContext {
  const context = {
    ...input,
    schema: input.schema ?? "dirgha.action-context/1",
    timestamp: input.timestamp ?? new Date().toISOString(),
    approvals: input.approvals ?? [],
  } as ActionContext;
  const errors = validateActionContext(context);
  if (errors.length > 0) {
    throw new TypeError(`Invalid action context: ${errors.join("; ")}`);
  }
  return snapshot(context);
}

/** Reject values that the shared JCS serializer would otherwise collapse. */
function assertJsonValue(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("canonical JSON cannot contain non-finite numbers");
    }
    return;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error("canonical JSON cannot contain a cycle");
    seen.add(value);
    for (const entry of value) {
      if (entry !== undefined) assertJsonValue(entry, seen);
    }
    seen.delete(value);
    return;
  }
  if (isObject(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("canonical JSON contains a non-JSON object");
    }
    if (seen.has(value)) throw new Error("canonical JSON cannot contain a cycle");
    seen.add(value);
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry !== undefined) assertJsonValue(entry, seen);
    }
    seen.delete(value);
    return;
  }
  throw new Error(`canonical JSON cannot contain ${typeof value}`);
}

/**
 * Hash the complete canonical action snapshot. Approvals are excluded because
 * they authorize this digest; including them would make the binding circular.
 */
export function computeActionDigest(context: ActionContext): string {
  const errors = validateActionContext(context);
  if (errors.length > 0) {
    throw new TypeError(`Invalid action context: ${errors.join("; ")}`);
  }
  const { approvals: _approvals, ...action } = context;
  const digestPayload = { ...action, approvals: [] };
  assertJsonValue(digestPayload);
  return `sha256:${sha256Hex(canonicalizeJcs(digestPayload))}`;
}

function pipelineFailure(
  operation: "intake" | "approval" | "execution",
  code: ActionPipelineFailureCode,
  message: string,
): PipelineFailure {
  return { module: null, operation, code, message };
}

function isToolResult(value: unknown): value is ToolResult {
  return isObject(value)
    && typeof value.isError === "boolean"
    && typeof value.content === "string";
}

function isActionResult(value: unknown): value is ActionResult {
  return isObject(value)
    && (value.status === "succeeded" || value.status === "failed" || value.status === "unknown");
}

function normalizeExecutionResult(result: ActionExecutionResult): ActionResult {
  if (isToolResult(result)) {
    const observed = {
      content: result.content,
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
    };
    if (result.isError) {
      return {
        ...observed,
        status: "failed",
        error: {
          code: result.error?.kind ?? "EXECUTION_FAILED",
          message: result.error?.message ?? result.content,
        },
      };
    }
    return {
      ...observed,
      status: "succeeded",
      ...(result.value !== undefined ? { value: result.value } : {}),
      ...(result.data !== undefined ? { data: result.data } : {}),
    };
  }
  if (isActionResult(result)) return { ...result };
  throw new Error("Execution callback must return a ToolResult or ActionResult");
}

function assessApproval(
  approval: ActionApproval | undefined,
  actionDigest: string,
  now: number,
): { readonly ok: true } | {
    readonly ok: false;
    readonly code: ActionPipelineFailureCode;
    readonly message: string;
  } {
  if (approval === undefined) {
    return {
      ok: false,
      code: "APPROVAL_REQUIRED",
      message: "ESCALATE requires an approval bound to the action digest",
    };
  }
  if (!isObject(approval)
    || typeof approval.actionDigest !== "string"
    || approval.actionDigest.trim().length === 0
    || typeof approval.expiresAt !== "string") {
    return {
      ok: false,
      code: "INVALID_APPROVAL",
      message: "Approval must include actionDigest and an ISO-8601 expiresAt timestamp",
    };
  }
  if (approval.actionDigest !== actionDigest) {
    return {
      ok: false,
      code: "APPROVAL_DIGEST_MISMATCH",
      message: "Approval digest does not match the exact action digest",
    };
  }
  const expiresAt = Date.parse(approval.expiresAt);
  if (!Number.isFinite(expiresAt)) {
    return {
      ok: false,
      code: "INVALID_APPROVAL",
      message: "Approval expiresAt must be a valid ISO-8601 timestamp",
    };
  }
  if (expiresAt <= now) {
    return {
      ok: false,
      code: "APPROVAL_EXPIRED",
      message: "Approval has expired",
    };
  }
  return { ok: true };
}

interface ResultInput {
  readonly action: ActionContext;
  readonly actionDigest: string | null;
  readonly decision: Decision;
  readonly reasonCode: string;
  readonly before?: BeforeActionResult;
  readonly failures?: readonly ActionPipelineFailure[];
  readonly outcome?: ActionResult;
  readonly afterAction?: AfterActionResult | null;
  readonly approval?: ActionApproval;
}

function makeResult(input: ResultInput): GovernedActionResult {
  const before = input.before;
  const outcome = input.outcome ?? { status: "unknown" };
  const afterAction = input.afterAction ?? null;
  const receiptInputs = input.actionDigest === null ? null : {
    actionId: input.action.actionId,
    actionDigest: input.actionDigest,
    decision: input.decision,
    reasonCode: input.reasonCode,
    policy: {
      id: input.action.policy.pack,
      digest: input.action.policy.digest,
    },
    approvals: [
      ...input.action.approvals,
      ...(input.approval !== undefined ? [input.approval] : []),
    ],
    obligations: before?.obligations ?? [],
    evidenceRefs: [
      ...(before?.evidenceRefs ?? []),
      ...(afterAction?.evidenceRefs ?? []),
    ],
    outcomeRef: outcome.outcomeRef ?? null,
    issuedAt: new Date().toISOString(),
  };

  return {
    actionDigest: input.actionDigest,
    decision: input.decision,
    reason: input.reasonCode,
    reasonCode: input.reasonCode,
    evaluations: before?.evaluations ?? [],
    failures: input.failures ?? before?.failures ?? [],
    outcome,
    afterAction,
    receiptInputs,
  };
}

/**
 * Evaluate and optionally execute one exact action. DENY and INDETERMINATE
 * never execute. ESCALATE executes only with a matching, unexpired approval.
 * afterAction runs once after every execution attempt and cannot rewrite the
 * policy decision or execution outcome.
 */
export async function executeGovernedAction(
  context: ActionContext,
  host: ModuleHost,
  execute: ActionExecutionCallback,
  approval?: ActionApproval,
): Promise<GovernedActionResult> {
  let action: ActionContext;
  try {
    action = snapshot(context);
  } catch (error) {
    const failure = pipelineFailure(
      "intake",
      "INVALID_ACTION_CONTEXT",
      `Action context is not cloneable: ${errorMessage(error)}`,
    );
    return makeResult({
      action: context,
      actionDigest: null,
      decision: "INDETERMINATE",
      reasonCode: failure.code,
      failures: [failure],
    });
  }

  let approvalSnapshot: ActionApproval | undefined;
  let approvalSnapshotFailure: PipelineFailure | undefined;
  if (approval !== undefined) {
    try {
      approvalSnapshot = snapshot(approval);
    } catch (error) {
      approvalSnapshotFailure = pipelineFailure(
        "approval",
        "INVALID_APPROVAL",
        `Approval is not cloneable: ${errorMessage(error)}`,
      );
    }
  }

  let before: BeforeActionResult;
  try {
    before = await host.beforeAction(action);
  } catch (error) {
    const failure: ModuleFailure = {
      module: null,
      operation: "beforeAction",
      code: "MODULE_THREW",
      message: `Module host beforeAction threw: ${errorMessage(error)}`,
    };
    return makeResult({
      action,
      actionDigest: null,
      decision: "INDETERMINATE",
      reasonCode: failure.code,
      failures: [failure],
    });
  }

  let actionDigest: string | null = null;
  let digestFailure: PipelineFailure | undefined;
  try {
    actionDigest = computeActionDigest(action);
  } catch (error) {
    digestFailure = pipelineFailure(
      "intake",
      "ACTION_DIGEST_FAILED",
      `Could not canonicalize action: ${errorMessage(error)}`,
    );
  }

  if (before.decision === "DENY" || before.decision === "INDETERMINATE") {
    return makeResult({
      action,
      actionDigest,
      decision: before.decision,
      reasonCode: before.reasonCode,
      before,
      failures: digestFailure ? [...before.failures, digestFailure] : before.failures,
      approval: approvalSnapshot,
    });
  }

  if (digestFailure || actionDigest === null) {
    return makeResult({
      action,
      actionDigest: null,
      decision: "INDETERMINATE",
      reasonCode: digestFailure?.code ?? "ACTION_DIGEST_FAILED",
      before,
      failures: [...before.failures, ...(digestFailure ? [digestFailure] : [])],
      approval: approvalSnapshot,
    });
  }

  // The real host only returns canonical decisions. Keep the execution gate
  // fail-closed even if a future host implementation violates that contract.
  const decision: unknown = before.decision;
  if (decision !== "ALLOW" && decision !== "ESCALATE") {
    const failure: ModuleFailure = {
      module: null,
      operation: "beforeAction",
      code: "MODULE_MALFORMED_RESPONSE",
      message: `Module host returned an unsupported decision: ${String(decision)}`,
    };
    return makeResult({
      action,
      actionDigest,
      decision: "INDETERMINATE",
      reasonCode: failure.code,
      before,
      failures: [...before.failures, failure],
      approval: approvalSnapshot,
    });
  }

  let executionAction = action;
  if (before.decision === "ESCALATE") {
    const assessment = approvalSnapshotFailure
      ? { ok: false as const, code: approvalSnapshotFailure.code, message: approvalSnapshotFailure.message }
      : assessApproval(approvalSnapshot, actionDigest, Date.now());
    if (!assessment.ok) {
      const failure = pipelineFailure("approval", assessment.code, assessment.message);
      return makeResult({
        action,
        actionDigest,
        decision: "ESCALATE",
        reasonCode: assessment.code,
        before,
        failures: [...before.failures, failure],
        approval: approvalSnapshot,
      });
    }

    executionAction = snapshot({
      ...action,
      approvals: [...action.approvals, approvalSnapshot!],
    });

    try {
      before = await host.beforeAction(executionAction);
    } catch (error) {
      const failure: ModuleFailure = {
        module: null,
        operation: "beforeAction",
        code: "MODULE_THREW",
        message: `Module host beforeAction threw after approval: ${errorMessage(error)}`,
      };
      return makeResult({
        action,
        actionDigest,
        decision: "INDETERMINATE",
        reasonCode: failure.code,
        before,
        failures: [...before.failures, failure],
        approval: approvalSnapshot,
      });
    }

    const approvedDecision: unknown = before.decision;
    if (approvedDecision !== "ALLOW") {
      if (approvedDecision === "DENY"
        || approvedDecision === "INDETERMINATE"
        || approvedDecision === "ESCALATE") {
        return makeResult({
          action,
          actionDigest,
          decision: approvedDecision,
          reasonCode: before.reasonCode,
          before,
          failures: before.failures,
          approval: approvalSnapshot,
        });
      }

      const failure: ModuleFailure = {
        module: null,
        operation: "beforeAction",
        code: "MODULE_MALFORMED_RESPONSE",
        message: `Module host returned an unsupported approved decision: ${String(approvedDecision)}`,
      };
      return makeResult({
        action,
        actionDigest,
        decision: "INDETERMINATE",
        reasonCode: failure.code,
        before,
        failures: [...before.failures, failure],
        approval: approvalSnapshot,
      });
    }

    // Policy evaluation may consume the remainder of the approval's lifetime.
    const postEvaluationAssessment = assessApproval(approvalSnapshot, actionDigest, Date.now());
    if (!postEvaluationAssessment.ok) {
      const failure = pipelineFailure(
        "approval",
        postEvaluationAssessment.code,
        postEvaluationAssessment.message,
      );
      return makeResult({
        action,
        actionDigest,
        decision: "ESCALATE",
        reasonCode: postEvaluationAssessment.code,
        before,
        failures: [...before.failures, failure],
        approval: approvalSnapshot,
      });
    }
  }

  let outcome: ActionResult;
  const executionFailures: PipelineFailure[] = [];
  try {
    outcome = normalizeExecutionResult(await execute(executionAction));
  } catch (error) {
    const timeout = error instanceof Error
      && (error.name === "TimeoutError" || error.name === "AbortError");
    outcome = {
      status: "failed",
      error: {
        code: timeout ? "TIMEOUT" : "EXECUTION_THREW",
        message: errorMessage(error),
      },
    };
    executionFailures.push(pipelineFailure(
      "execution",
      "EXECUTION_THREW",
      `Execution callback threw: ${errorMessage(error)}`,
    ));
  }

  let afterAction: AfterActionResult;
  try {
    afterAction = await host.afterAction(executionAction, outcome);
  } catch (error) {
    const failure: ModuleFailure = {
      module: null,
      operation: "afterAction",
      code: "MODULE_THREW",
      message: `Module host afterAction threw: ${errorMessage(error)}`,
    };
    afterAction = {
      ok: false,
      reasonCode: failure.code,
      evidenceRefs: [],
      observations: [],
      evaluations: [],
      failures: [failure],
    };
  }

  return makeResult({
    action,
    actionDigest,
    decision: before.decision,
    reasonCode: before.reasonCode,
    before,
    failures: [...before.failures, ...executionFailures],
    outcome,
    afterAction,
    approval: approvalSnapshot,
  });
}

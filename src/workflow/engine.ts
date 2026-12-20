/**
 * Deterministic workflow engine with step memoization (MO1).
 *
 * Steps run in deterministic topological order (declaration order breaks
 * ties). Completed steps are recorded in the versioned checkpoint payload
 * keyed by their deterministic memoization key, so a re-run or resume from a
 * checkpoint never re-executes a completed step whose contract + input still
 * match. Every step may declare retry, timeout and approval policies; all
 * outcomes are recorded in a deterministic trace with monotonic `seq`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { CheckpointFormatError, StepApprovalDeniedError, StepApprovalRequiredError, StepOutputValidationError, StepTimeoutError, WorkflowError, WorkflowValidationError } from "./errors.js";
import {
  createCheckpointEnvelope,
  decodeCheckpointEnvelope,
} from "./checkpoint.js";
import {
  assertJsonObject,
  computeStepMemoKey,
  isPlainObject,
  resolveExecutionOrder,
  stepOutputErrors,
  validateStepInput,
  validateWorkflowDefinition,
} from "./schema.js";
import type {
  ApprovalRequest,
  ExecuteWorkflowOptions,
  JsonObject,
  StepCheckpointRecord,
  StepDefinition,
  StepRunContext,
  WorkflowCheckpointPayload,
  WorkflowDefinition,
  WorkflowErrorInfo,
  WorkflowRunResult,
  WorkflowTraceEvent,
} from "./types.js";

type NewTraceEvent = WorkflowTraceEvent extends infer Event
  ? Event extends { seq: number }
    ? Omit<Event, "seq">
    : never
  : never;

const DEFAULT_SLEEP = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

function defaultNow(): string {
  return new Date().toISOString();
}

function validatePriorPayload(
  raw: unknown,
  definition: WorkflowDefinition,
): WorkflowCheckpointPayload | undefined {
  if (raw === undefined || raw === null) return undefined;
  const { payload } = decodeCheckpointEnvelope<WorkflowCheckpointPayload>(raw);
  if (!isPlainObject(payload)) {
    throw new CheckpointFormatError("checkpoint payload must be an object");
  }
  if (payload.workflowId !== definition.id) {
    throw new CheckpointFormatError(
      `checkpoint workflowId "${String(payload.workflowId)}" does not match workflow "${definition.id}"`,
    );
  }
  if (typeof payload.workflowVersion !== "string") {
    throw new CheckpointFormatError("checkpoint workflowVersion must be a string");
  }
  if (!isPlainObject(payload.steps)) {
    throw new CheckpointFormatError("checkpoint steps must be an object");
  }
  if (
    payload.status !== "running" &&
    payload.status !== "completed" &&
    payload.status !== "failed"
  ) {
    throw new CheckpointFormatError("checkpoint status is invalid");
  }
  const steps: Record<string, StepCheckpointRecord> = {};
  for (const [id, record] of Object.entries(payload.steps)) {
    if (!isPlainObject(record)) {
      throw new CheckpointFormatError(`checkpoint record for step "${id}" must be an object`);
    }
    if (
      record.stepId !== id ||
      record.status !== "completed" ||
      typeof record.memoKey !== "string" ||
      !isPlainObject(record.output) ||
      typeof record.attempts !== "number" ||
      !Number.isInteger(record.attempts) ||
      record.attempts < 1
    ) {
      throw new CheckpointFormatError(`checkpoint record for step "${id}" is invalid`);
    }
    steps[id] = {
      stepId: id,
      memoKey: record.memoKey,
      status: "completed",
      output: record.output as JsonObject,
      attempts: record.attempts,
    };
  }
  return {
    workflowId: payload.workflowId,
    workflowVersion: payload.workflowVersion,
    steps,
    status: payload.status,
    updatedAt: typeof payload.updatedAt === "string" ? payload.updatedAt : undefined,
  };
}

function resolveStepInput(
  step: StepDefinition,
  workflowInput: JsonObject,
  outputs: Record<string, JsonObject>,
): JsonObject {
  let input: unknown;
  if (step.input) {
    try {
      input = step.input({ workflowInput, outputs });
    } catch (error) {
      throw new WorkflowValidationError(
        `step "${step.id}" input resolver failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    assertJsonObject(input, `step "${step.id}" input`);
  } else {
    // Default resolver: pass the workflow input through; the step's declared
    // input schema validates it strictly (unknown keys are rejected).
    input = workflowInput;
  }
  validateStepInput(step.id, step.inputs, input);
  return input as JsonObject;
}

async function runWithTimeout(
  step: StepDefinition,
  input: JsonObject,
  context: StepRunContext,
  timeoutMs: number | undefined,
  outerSignal: AbortSignal | undefined,
): Promise<JsonObject> {
  if (timeoutMs === undefined) {
    return step.run(input, context);
  }
  const controller = new AbortController();
  const onOuterAbort = (): void => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort(outerSignal.reason);
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`step "${step.id}" timed out`));
      reject(new StepTimeoutError(step.id, timeoutMs));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });

  try {
    const execution = Promise.resolve().then(() =>
      step.run(input, { ...context, signal: controller.signal }),
    );
    return await Promise.race([execution, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

function errorInfo(error: unknown, stepId?: string): WorkflowErrorInfo {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      code: error instanceof WorkflowError ? error.code : "STEP_FAILED",
      message: error.message,
      stepId,
    };
  }
  return {
    name: "Error",
    code: "STEP_FAILED",
    message: String(error),
    stepId,
  };
}

/**
 * Execute a workflow definition deterministically. Contract/definition
 * validation errors and checkpoint envelope errors (unsupported version,
 * checksum mismatch, malformed envelope) throw named errors; step runtime
 * failures (retries exhausted, timeout, approval denied/missing) return a
 * `status: "failed"` result with a checkpoint and deterministic trace.
 */
export async function executeWorkflow(
  definition: WorkflowDefinition,
  options: ExecuteWorkflowOptions = {},
): Promise<WorkflowRunResult> {
  validateWorkflowDefinition(definition);
  const workflowInput = options.input ?? {};
  assertJsonObject(workflowInput, "workflow input");
  const now = options.now ?? defaultNow;
  const sleep = options.sleep ?? DEFAULT_SLEEP;
  const order = resolveExecutionOrder(definition);

  const prior = validatePriorPayload(options.checkpoint, definition);
  const state: WorkflowCheckpointPayload = {
    workflowId: definition.id,
    workflowVersion: definition.version,
    steps: prior ? { ...prior.steps } : {},
    status: "running",
    updatedAt: now(),
  };

  const trace: WorkflowTraceEvent[] = [];
  let seq = 0;
  const emit = (event: NewTraceEvent): void => {
    seq += 1;
    trace.push({ ...event, seq } as WorkflowTraceEvent);
  };

  const outputs: Record<string, JsonObject> = {};
  const executedSteps: string[] = [];
  const memoizedSteps: string[] = [];

  emit({
    type: "workflow_started",
    workflowId: definition.id,
    workflowVersion: definition.version,
  });

  const failedResult = (info: WorkflowErrorInfo): WorkflowRunResult => {
    state.status = "failed";
    state.updatedAt = now();
    emit({
      type: "workflow_failed",
      workflowId: definition.id,
      errorName: info.name,
      errorMessage: info.message,
      stepId: info.stepId,
    });
    return {
      workflowId: definition.id,
      workflowVersion: definition.version,
      status: "failed",
      outputs,
      checkpoint: createCheckpointEnvelope(state),
      trace,
      executedSteps,
      memoizedSteps,
      error: info,
    };
  };

  for (const step of order) {
    const stepInput = resolveStepInput(step, workflowInput, outputs);
    const memoKey = computeStepMemoKey({
      workflowId: definition.id,
      workflowVersion: definition.version,
      stepId: step.id,
      stepMemoKey: step.memoKey,
      input: stepInput,
    });

    const cached = state.steps[step.id];
    if (
      cached &&
      cached.status === "completed" &&
      cached.memoKey === memoKey &&
      stepOutputErrors(step.id, step.outputs, cached.output).length === 0
    ) {
      outputs[step.id] = cached.output;
      memoizedSteps.push(step.id);
      emit({
        type: "step_memoized",
        stepId: step.id,
        memoKey,
        output: cached.output,
      });
      continue;
    }

    if (step.requiresApproval) {
      const reason = typeof step.requiresApproval === "string" ? step.requiresApproval : undefined;
      emit({
        type: "step_approval_requested",
        stepId: step.id,
        memoKey,
        ...(reason !== undefined ? { reason } : {}),
      });
      if (!options.approvalHook) {
        return failedResult(errorInfo(new StepApprovalRequiredError(step.id), step.id));
      }
      const request: ApprovalRequest = {
        workflowId: definition.id,
        stepId: step.id,
        memoKey,
        input: stepInput,
        ...(reason !== undefined ? { reason } : {}),
      };
      let approved = false;
      let decisionReason: string | undefined;
      try {
        const decision = await options.approvalHook(request);
        if (typeof decision === "boolean") {
          approved = decision;
        } else if (isPlainObject(decision) && typeof decision.approved === "boolean") {
          approved = decision.approved;
          decisionReason = typeof decision.reason === "string" ? decision.reason : undefined;
        } else {
          throw new WorkflowValidationError(
            "approval hook must return a boolean or { approved: boolean, reason?: string }",
          );
        }
      } catch (error) {
        if (error instanceof WorkflowValidationError) throw error;
        approved = false;
        decisionReason = error instanceof Error ? error.message : String(error);
      }
      emit({
        type: "step_approval_decided",
        stepId: step.id,
        memoKey,
        approved,
        ...(decisionReason !== undefined ? { reason: decisionReason } : {}),
      });
      if (!approved) {
        return failedResult(
          errorInfo(new StepApprovalDeniedError(step.id, decisionReason), step.id),
        );
      }
    }

    const maxAttempts = step.retry?.maxAttempts ?? 1;
    const delayMs = step.retry?.delayMs ?? 0;
    let completed = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      emit({
        type: "step_started",
        stepId: step.id,
        attempt,
        memoKey,
      });
      try {
        const context: StepRunContext = {
          workflowId: definition.id,
          stepId: step.id,
          attempt,
          memoKey,
          signal: options.signal ?? new AbortController().signal,
        };
        const rawOutput = await runWithTimeout(
          step,
          stepInput,
          context,
          step.timeoutMs,
          options.signal,
        );
        const outputErrors = stepOutputErrors(step.id, step.outputs, rawOutput);
        if (outputErrors.length > 0) {
          throw new StepOutputValidationError(step.id, outputErrors.join("; "));
        }
        const output = rawOutput as JsonObject;
        state.steps[step.id] = {
          stepId: step.id,
          memoKey,
          status: "completed",
          output,
          attempts: attempt,
        };
        outputs[step.id] = output;
        executedSteps.push(step.id);
        emit({
          type: "step_completed",
          stepId: step.id,
          attempt,
          memoKey,
          output,
        });
        completed = true;
        break;
      } catch (error) {
        const info = errorInfo(error, step.id);
        if (error instanceof StepTimeoutError) {
          emit({
            type: "step_timed_out",
            stepId: step.id,
            attempt,
            memoKey,
            timeoutMs: error.timeoutMs,
          });
        }
        if (attempt < maxAttempts) {
          emit({
            type: "step_retried",
            stepId: step.id,
            attempt,
            memoKey,
            errorName: info.name,
            errorMessage: info.message,
          });
          if (delayMs > 0) await sleep(delayMs);
          continue;
        }
        emit({
          type: "step_failed",
          stepId: step.id,
          attempt,
          memoKey,
          errorName: info.name,
          errorMessage: info.message,
        });
        return failedResult(info);
      }
    }
    if (!completed) {
      return failedResult(
        errorInfo(new Error(`step "${step.id}" did not complete`), step.id),
      );
    }
  }

  state.status = "completed";
  state.updatedAt = now();
  emit({
    type: "workflow_completed",
    workflowId: definition.id,
    outputs,
  });
  return {
    workflowId: definition.id,
    workflowVersion: definition.version,
    status: "completed",
    outputs,
    checkpoint: createCheckpointEnvelope(state),
    trace,
    executedSteps,
    memoizedSteps,
  };
}

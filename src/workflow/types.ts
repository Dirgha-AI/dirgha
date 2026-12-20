/**
 * Typed workflow/step contract (MO1).
 *
 * A workflow is a deterministic, declarative list of steps. Every step
 * declares its input and output schemas, optional retry/timeout policy,
 * optional approval hook and an optional static memo-key component. The
 * engine validates the definition and each step's resolved input/output at
 * runtime, memoizes completed steps by a deterministic key, and emits a
 * deterministic trace that can be compared byte-for-byte in tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CheckpointEnvelope } from "./checkpoint.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Runtime field types supported by the built-in contract validator. */
export type FieldType = "string" | "number" | "boolean" | "object" | "array" | "json";

export interface FieldSpec {
  type: FieldType;
  /** Defaults to true. Set false for optional inputs. */
  required?: boolean;
  description?: string;
  /** Optional closed set of allowed primitive values. */
  enum?: readonly JsonPrimitive[];
}

export type StepInputSchema = Record<string, FieldSpec>;
export type StepOutputSchema = Record<string, FieldSpec>;

export interface RetryPolicy {
  /** Total attempts including the first one. Must be an integer >= 1. */
  maxAttempts: number;
  /** Optional delay between attempts in milliseconds (default 0). */
  delayMs?: number;
}

export interface ApprovalRequest {
  workflowId: string;
  stepId: string;
  memoKey: string;
  input: JsonObject;
  reason?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

export type ApprovalHook = (
  request: ApprovalRequest,
) => ApprovalDecision | boolean | Promise<ApprovalDecision | boolean>;

export interface StepRunContext {
  workflowId: string;
  stepId: string;
  attempt: number;
  memoKey: string;
  /** Aborted when the step's timeout fires. */
  signal: AbortSignal;
}

export type StepInputResolver = (context: {
  workflowInput: JsonObject;
  outputs: Readonly<Record<string, JsonObject>>;
}) => JsonObject;

export interface StepDefinition {
  id: string;
  description?: string;
  inputs: StepInputSchema;
  outputs: StepOutputSchema;
  /**
   * Optional static memo-key component. Change it to invalidate cached
   * results for this step without changing its id or inputs.
   */
  memoKey?: string;
  /** Step ids that must complete before this step runs. */
  dependsOn?: readonly string[];
  /**
   * Resolves the step's typed input from the workflow input and prior step
   * outputs. Defaults to the workflow input itself.
   */
  input?: StepInputResolver;
  retry?: RetryPolicy;
  /** Per-attempt timeout in milliseconds. Must be a positive integer. */
  timeoutMs?: number;
  /** Require approval before the step runs. A string is the reason shown. */
  requiresApproval?: boolean | string;
  run: (input: JsonObject, context: StepRunContext) => JsonObject | Promise<JsonObject>;
}

export interface WorkflowDefinition {
  id: string;
  version: string;
  description?: string;
  steps: readonly StepDefinition[];
}

export interface StepCheckpointRecord {
  stepId: string;
  /** Composite memoization key bound to the step contract and input. */
  memoKey: string;
  status: "completed";
  output: JsonObject;
  attempts: number;
}

export interface WorkflowCheckpointPayload {
  workflowId: string;
  workflowVersion: string;
  steps: Record<string, StepCheckpointRecord>;
  status: "running" | "completed" | "failed";
  updatedAt?: string;
}

export type WorkflowTraceEvent =
  | {
      seq: number;
      type: "workflow_started";
      workflowId: string;
      workflowVersion: string;
    }
  | {
      seq: number;
      type: "step_started";
      stepId: string;
      attempt: number;
      memoKey: string;
    }
  | {
      seq: number;
      type: "step_completed";
      stepId: string;
      attempt: number;
      memoKey: string;
      output: JsonObject;
    }
  | {
      seq: number;
      type: "step_memoized";
      stepId: string;
      memoKey: string;
      output: JsonObject;
    }
  | {
      seq: number;
      type: "step_failed";
      stepId: string;
      attempt: number;
      memoKey: string;
      errorName: string;
      errorMessage: string;
    }
  | {
      seq: number;
      type: "step_retried";
      stepId: string;
      attempt: number;
      memoKey: string;
      errorName: string;
      errorMessage: string;
    }
  | {
      seq: number;
      type: "step_approval_requested";
      stepId: string;
      memoKey: string;
      reason?: string;
    }
  | {
      seq: number;
      type: "step_approval_decided";
      stepId: string;
      memoKey: string;
      approved: boolean;
      reason?: string;
    }
  | {
      seq: number;
      type: "step_timed_out";
      stepId: string;
      attempt: number;
      memoKey: string;
      timeoutMs: number;
    }
  | {
      seq: number;
      type: "workflow_completed";
      workflowId: string;
      outputs: Record<string, JsonObject>;
    }
  | {
      seq: number;
      type: "workflow_failed";
      workflowId: string;
      errorName: string;
      errorMessage: string;
      stepId?: string;
    };

export interface WorkflowErrorInfo {
  name: string;
  code: string;
  message: string;
  stepId?: string;
}

export interface WorkflowRunResult {
  workflowId: string;
  workflowVersion: string;
  status: "completed" | "failed";
  outputs: Record<string, JsonObject>;
  /** Latest versioned + checksummed checkpoint, ready to persist. */
  checkpoint: CheckpointEnvelope<WorkflowCheckpointPayload>;
  trace: WorkflowTraceEvent[];
  executedSteps: string[];
  memoizedSteps: string[];
  error?: WorkflowErrorInfo;
}

export interface ExecuteWorkflowOptions {
  /** Workflow-level input object. Must be JSON-serializable. */
  input?: JsonObject;
  /** Prior checkpoint envelope, parsed object or JSON string. */
  checkpoint?: unknown;
  approvalHook?: ApprovalHook;
  /** Injected clock (deterministic tests can pin it). Defaults to Date.now. */
  now?: () => string;
  /** Injected delay used by retry policy. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

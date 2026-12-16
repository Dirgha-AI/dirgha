/**
 * Computer-use adapter seam and plan executor.
 *
 * The executor asks the standalone policy before every step and stops on the
 * first denial or failure. No real adapter is implemented in this spike.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createComputerUsePolicy,
  validatePlan,
  type ApprovalToken,
  type ComputerUsePolicy,
  type Plan,
  type PolicyDecision,
  type Sha256Digest,
  type Step,
} from "./planner.js";

export type AdapterResult =
  | {
      readonly stepId: string;
      readonly status: "simulated";
      readonly simulated: true;
      readonly content: string;
      readonly data?: unknown;
    }
  | {
      readonly stepId: string;
      readonly status: "executed";
      readonly simulated: false;
      readonly content: string;
      readonly data?: unknown;
    }
  | {
      readonly stepId: string;
      readonly status: "failed";
      readonly simulated: boolean;
      readonly content: string;
      readonly error: { readonly code: string; readonly message: string };
    };

/**
 * Real adapters are explicitly not implemented. A future adapter must preserve
 * the policy-before-execute ordering provided by executePlan.
 */
export interface ComputerUseAdapter {
  readonly name: string;
  execute(step: Step, approvalToken?: ApprovalToken): Promise<AdapterResult>;
}

export type PlanExecutionDecision = PolicyDecision
  | { readonly allowed: false; readonly reason: "aborted"; readonly message: string };

export interface PlanExecutionEntry {
  readonly stepId: string;
  readonly decision: PlanExecutionDecision;
  readonly result?: AdapterResult;
}

export interface PlanExecutionReport {
  readonly planDigest: Sha256Digest;
  readonly adapter: string;
  readonly completed: boolean;
  readonly steps: readonly PlanExecutionEntry[];
}

export interface ExecutePlanOptions {
  readonly policy?: ComputerUsePolicy;
  readonly approvalToken?: ApprovalToken;
  readonly signal?: AbortSignal;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAdapterResult(value: unknown): value is AdapterResult {
  if (typeof value !== "object" || value === null) return false;
  const result = value as Record<string, unknown>;
  if (typeof result.stepId !== "string" || typeof result.content !== "string") return false;
  if (typeof result.simulated !== "boolean") return false;
  if (result.status === "simulated") return result.simulated === true;
  if (result.status === "executed") return result.simulated === false;
  if (result.status === "failed") {
    return typeof result.error === "object"
      && result.error !== null
      && typeof (result.error as Record<string, unknown>).code === "string"
      && typeof (result.error as Record<string, unknown>).message === "string";
  }
  return false;
}

/**
 * Execute a validated plan in order. Observe steps run without an approval
 * token; every non-observe step is default-denied unless policy allows it.
 */
export async function executePlan(
  plan: Plan,
  adapter: ComputerUseAdapter,
  options: ExecutePlanOptions = {},
): Promise<PlanExecutionReport> {
  validatePlan(plan);
  const policy = options.policy ?? createComputerUsePolicy();
  const entries: PlanExecutionEntry[] = [];
  const report = (completed: boolean): PlanExecutionReport => ({
    planDigest: plan.digest,
    adapter: adapter.name,
    completed,
    steps: entries,
  });

  for (const step of plan.steps) {
    if (options.signal?.aborted) {
      entries.push({
        stepId: step.id,
        decision: { allowed: false, reason: "aborted", message: "plan execution was aborted" },
      });
      return report(false);
    }

    const decision = policy.evaluate(plan, step, options.approvalToken);
    if (!decision.allowed) {
      entries.push({ stepId: step.id, decision });
      return report(false);
    }

    try {
      const result = await adapter.execute(
        step,
        step.action.kind === "observe" ? undefined : options.approvalToken,
      );
      if (!isAdapterResult(result) || result.stepId !== step.id) {
        entries.push({
          stepId: step.id,
          decision,
          result: {
            stepId: step.id,
            status: "failed",
            simulated: false,
            content: "adapter returned an invalid result",
            error: { code: "INVALID_ADAPTER_RESULT", message: "result did not match the adapter contract" },
          },
        });
        return report(false);
      }
      entries.push({ stepId: step.id, decision, result });
      if (result.status === "failed") return report(false);
    } catch (error) {
      entries.push({
        stepId: step.id,
        decision,
        result: {
          stepId: step.id,
          status: "failed",
          simulated: false,
          content: "adapter execution failed",
          error: { code: "ADAPTER_THREW", message: errorMessage(error) },
        },
      });
      return report(false);
    }
  }

  return report(true);
}

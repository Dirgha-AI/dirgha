/**
 * Guard explain traces.
 *
 * Levels:
 *   notes — every evaluated rule, compact fields only.
 *   fails — failing (deny/ask) and synthetic fail-closed steps, compact fields.
 *   full  — every evaluated rule with rule resource/reason, masked inputs and
 *           observed call values.
 *
 * Trace hashing is deterministic: no timestamps, JCS canonical JSON, sorted
 * rule ids. `verifyGuardTrace` recomputes both digests and fails closed.
 */

import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import {
  GUARD_EXPLAIN_SCHEMA,
  type ExplainLevel,
  type GuardMaskingSummary,
  type GuardTrace,
  type GuardTraceStep,
} from "./types.js";

function compactStep(step: GuardTraceStep): GuardTraceStep {
  return {
    ruleId: step.ruleId,
    action: step.action,
    effect: step.effect,
    matched: step.matched,
    source: step.source,
  };
}

function fullStep(step: GuardTraceStep): GuardTraceStep {
  const out: GuardTraceStep = {
    ruleId: step.ruleId,
    action: step.action,
    effect: step.effect,
    matched: step.matched,
    source: step.source,
  };
  if (step.index !== undefined) out.index = step.index;
  if (step.resource !== undefined) out.resource = step.resource;
  if (step.reason !== undefined) out.reason = step.reason;
  if (step.inputs !== undefined) out.inputs = step.inputs;
  if (step.observed !== undefined) out.observed = step.observed;
  return out;
}

/** Filter the full evaluation step list to the requested explain level. */
export function selectTraceSteps(
  steps: GuardTraceStep[],
  level: ExplainLevel,
): GuardTraceStep[] {
  if (level === "notes") return steps.map(compactStep);
  if (level === "fails") {
    return steps
      .filter(
        (step) =>
          (step.matched && step.effect !== "allow") ||
          step.source === "synthetic",
      )
      .map(compactStep);
  }
  return steps.map(fullStep);
}

export interface BuildGuardTraceParams {
  level: ExplainLevel;
  inputs: Record<string, unknown>;
  masking: GuardMaskingSummary;
  decisiveRuleId: string;
  ruleIds: string[];
  /** Unfiltered steps (full detail); filtered by level here. */
  allSteps: GuardTraceStep[];
}

/** Build a deterministic, hashed Guard explain trace. */
export function buildGuardTrace(params: BuildGuardTraceParams): GuardTrace {
  const steps = selectTraceSteps(params.allSteps, params.level);
  const ruleIds = [...new Set(params.ruleIds)].sort();
  const inputsDigest = sha256Hex(canonicalizeJcs(params.inputs));
  const body: Omit<GuardTrace, "traceHash" | "traceId"> = {
    schemaVersion: GUARD_EXPLAIN_SCHEMA,
    level: params.level,
    decisiveRuleId: params.decisiveRuleId,
    ruleIds,
    inputs: params.inputs,
    inputsDigest,
    masking: {
      applied: params.masking.applied,
      redactions: params.masking.redactions,
    },
    steps,
  };
  const traceHash = sha256Hex(canonicalizeJcs(body));
  const traceId = `sha256:${sha256Hex(canonicalizeJcs({ ...body, traceHash }))}`;
  return { ...body, traceHash, traceId };
}

export interface GuardTraceVerification {
  valid: boolean;
  reason?: string;
}

/** Verify a trace's schema, inputs digest, trace hash and trace id. */
export function verifyGuardTrace(trace: GuardTrace): GuardTraceVerification {
  if (!trace || typeof trace !== "object") {
    return { valid: false, reason: "invalid_trace" };
  }
  if (trace.schemaVersion !== GUARD_EXPLAIN_SCHEMA) {
    return {
      valid: false,
      reason: `unsupported_trace_schema:${String((trace as { schemaVersion?: unknown }).schemaVersion)}`,
    };
  }
  if (
    typeof trace.traceHash !== "string" ||
    typeof trace.traceId !== "string" ||
    !trace.inputs ||
    typeof trace.inputs !== "object"
  ) {
    return { valid: false, reason: "malformed_trace" };
  }
  const { traceHash, traceId, ...body } = trace;
  let expectedHash: string;
  let expectedId: string;
  let expectedInputsDigest: string;
  try {
    expectedInputsDigest = sha256Hex(canonicalizeJcs(trace.inputs));
    expectedHash = sha256Hex(canonicalizeJcs(body));
    expectedId = `sha256:${sha256Hex(canonicalizeJcs({ ...body, traceHash }))}`;
  } catch (err) {
    return {
      valid: false,
      reason: `unhashable_trace:${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (expectedInputsDigest !== trace.inputsDigest) {
    return { valid: false, reason: "inputs_digest_mismatch" };
  }
  if (expectedHash !== traceHash) {
    return { valid: false, reason: "trace_hash_mismatch" };
  }
  if (expectedId !== traceId) {
    return { valid: false, reason: "trace_id_mismatch" };
  }
  return { valid: true };
}

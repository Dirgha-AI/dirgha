/**
 * WASM gate decision receipts — canonical Guard decisions for the bundled
 * `lokahi_gate.wasm` verdict.
 *
 * The runtime permission engine evaluates the WASM gate synchronously and
 * returns a plain `PermissionDecision`. That shape cannot carry a receipt, so
 * this bridge turns a gate verdict into the same canonical `GuardDecision`
 * every other Guard module produces (same schema, same explain trace, same
 * evidence) and appends it to the shared decision log. The log emits the
 * `guard.decision` receipt through the one signing path, so a WASM verdict is
 * offline-verifiable exactly like a TypeScript rule verdict.
 *
 * Write failure fails closed with the same frozen rule id as the TypeScript
 * path (`guard.audit_unavailable`): allow/deny from the gate downgrade to deny,
 * an existing deny stays deny.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import type { DecisionAuditResolution } from "../decision-audit.js";
import type { GuardDecisionLog, GuardDecisionLogRecord } from "./decision-log.js";
import { buildGuardTrace } from "./explain.js";
import { maskGuardRecord, type GuardMaskOptions } from "./masking.js";
import {
  GUARD_ACTIONS,
  GUARD_DECISION_SCHEMA,
  type ExplainLevel,
  type GuardCall,
  type GuardDecision,
  type GuardMaskingSummary,
  type GuardTraceStep,
} from "./types.js";

/** Module name recorded on every WASM gate decision/receipt. */
export const WASM_GATE_MODULE = "lokahi-gate-wasm";

/**
 * Frozen synthetic rule ids for gate verdicts. `lokahi_gate_allow` is an allow
 * rule id; the other two are deny ids. They live in
 * `GUARD_FROZEN_RULE_IDS` so scanners and docs can enumerate them.
 */
export const WASM_GATE_RULE_ALLOW = "lokahi_gate_allow";
export const WASM_GATE_RULE_DENIED = "lokahi_gate_denied";
export const WASM_GATE_RULE_UNAVAILABLE = "lokahi_gate_unavailable";

/** Same fail-closed rule id the TypeScript adapter path uses. */
export const GUARD_AUDIT_UNAVAILABLE_RULE = "guard.audit_unavailable";

/** The subset of `LokahiGateResult` this bridge needs. */
export interface WasmGateVerdict {
  allowed: boolean;
  reason: string;
}

export interface WasmGateDecisionInput {
  /** Canonical call the gate evaluated. */
  call: GuardCall;
  gate: WasmGateVerdict;
  /** Whether the payload was evaluated in S2-critical mode. */
  isS2Critical?: boolean;
  explain?: ExplainLevel;
  maskKeys?: Array<string | RegExp>;
  /** SHA-256 of the gate module bytes; pins the gate build. */
  wasmDigest?: string;
  /** Snapshot token override. Default derives from evaluator + digest. */
  policyVersion?: string;
}

export interface WasmGateEnforceResult {
  decision: GuardDecision;
  /** True only when a decision-log record (and its receipt) was written. */
  logged: boolean;
  logRecord?: GuardDecisionLogRecord;
  auditError?: string;
}

export interface EnforceWasmGateInput extends WasmGateDecisionInput {
  log?: GuardDecisionLog;
  module?: string;
  sessionId?: string;
  callId?: string;
  latencyMs?: number;
  mode?: string;
  approvalMode?: string;
  resolution?: DecisionAuditResolution;
}

/** Frozen rule id for the gate verdict (allow or deny). */
export function wasmGateRuleId(gate: WasmGateVerdict): string {
  if (gate.allowed) return WASM_GATE_RULE_ALLOW;
  return gate.reason === "lokahi_gate_denied"
    ? WASM_GATE_RULE_DENIED
    : WASM_GATE_RULE_UNAVAILABLE;
}

/**
 * Deterministic policy snapshot token for the gate. It commits to the
 * evaluator name, the gate build digest when known and the evaluation mode —
 * never to a timestamp, so the same gate always yields the same token.
 */
export function wasmGatePolicyVersion(input: {
  wasmDigest?: string;
  isS2Critical?: boolean;
}): string {
  const digest = sha256Hex(
    canonicalizeJcs({
      evaluator: WASM_GATE_MODULE,
      wasm_digest: input.wasmDigest ?? null,
      s2_critical: Boolean(input.isS2Critical),
    }),
  );
  return `${WASM_GATE_MODULE}.v1+${digest.slice(0, 16)}`;
}

function buildInputs(
  call: GuardCall,
  maskOptions: GuardMaskOptions,
  isS2Critical: boolean | undefined,
): { inputs: Record<string, unknown>; masking: GuardMaskingSummary } {
  const raw: Record<string, unknown> = {};
  if (call && typeof call === "object") {
    raw.tool = typeof call.tool === "string" ? call.tool : String(call.tool ?? "");
    raw.action = typeof call.action === "string" ? call.action : String(call.action ?? "");
    raw.target = typeof call.target === "string" ? call.target : String(call.target ?? "");
    if (call.actor !== undefined) raw.actor = call.actor;
    if (call.inputs !== undefined) raw.input = call.inputs;
    if (call.metadata !== undefined) raw.metadata = call.metadata;
  }
  if (isS2Critical !== undefined) {
    raw.metadata = {
      ...(raw.metadata as Record<string, unknown> | undefined),
      s2_critical: isS2Critical,
    };
  }
  const masked = maskGuardRecord(raw, maskOptions);
  return {
    inputs: masked.value,
    masking: { applied: masked.applied, redactions: masked.redactions },
  };
}

function syntheticDecision(params: {
  call: GuardCall;
  ruleId: string;
  effect: "allow" | "deny";
  reason: string;
  gateReason?: string;
  isS2Critical?: boolean;
  explain: ExplainLevel;
  maskOptions: GuardMaskOptions;
  policyVersion: string;
}): GuardDecision {
  const { inputs, masking } = buildInputs(
    params.call,
    params.maskOptions,
    params.isS2Critical,
  );
  const observed: Record<string, unknown> = {
    tool: inputs.tool,
    action: inputs.action,
    target: inputs.target,
    evaluator: WASM_GATE_MODULE,
  };
  if (params.gateReason !== undefined) observed.gate_reason = params.gateReason;
  if (params.isS2Critical !== undefined) {
    observed.s2_critical = params.isS2Critical;
  }
  const step: GuardTraceStep = {
    ruleId: params.ruleId,
    action: "*",
    effect: params.effect,
    matched: true,
    source: "synthetic",
    reason: params.reason,
    inputs,
    observed,
  };
  const trace = buildGuardTrace({
    level: params.explain,
    inputs,
    masking,
    decisiveRuleId: params.ruleId,
    ruleIds: [params.ruleId],
    allSteps: [step],
  });
  return {
    schemaVersion: GUARD_DECISION_SCHEMA,
    effect: params.effect,
    allowed: params.effect === "allow",
    requiresApproval: false,
    ruleIds: trace.ruleIds,
    reason: params.reason,
    policyVersion: params.policyVersion,
    trace,
  };
}

/** True when the call is a well-formed canonical Guard call. */
function validateCall(call: GuardCall): string[] {
  if (!call || typeof call !== "object") return ["call must be an object"];
  const issues: string[] = [];
  if (typeof call.tool !== "string" || call.tool.trim().length === 0) {
    issues.push("tool must be a non-empty string");
  }
  if (
    typeof call.action !== "string" ||
    !(GUARD_ACTIONS as readonly string[]).includes(call.action)
  ) {
    issues.push(`action must be one of ${GUARD_ACTIONS.join("|")}`);
  }
  if (typeof call.target !== "string" || call.target.trim().length === 0) {
    issues.push("target must be a non-empty string");
  }
  return issues;
}

/**
 * Build the canonical Guard decision for a WASM gate verdict. A malformed call
 * fails closed with `guard.invalid_call` instead of producing an
 * unrepresentable decision.
 */
export function buildWasmGateGuardDecision(input: WasmGateDecisionInput): GuardDecision {
  const explain = input.explain ?? "fails";
  const maskOptions: GuardMaskOptions = {
    ...(input.maskKeys !== undefined ? { maskKeys: input.maskKeys } : {}),
  };
  const policyVersion =
    input.policyVersion ??
    wasmGatePolicyVersion({
      ...(input.wasmDigest !== undefined ? { wasmDigest: input.wasmDigest } : {}),
      ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
    });

  const issues = validateCall(input.call);
  if (issues.length > 0) {
    const reason = `guard.invalid_call: ${issues.join("; ")}`;
    return syntheticDecision({
      call: input.call,
      ruleId: "guard.invalid_call",
      effect: "deny",
      reason,
      explain,
      maskOptions,
      policyVersion,
    });
  }

  const ruleId = wasmGateRuleId(input.gate);
  const reason = input.gate.allowed
    ? `${WASM_GATE_MODULE}: ${input.gate.reason}`
    : `${WASM_GATE_MODULE}: ${
        input.gate.reason === "lokahi_gate_denied"
          ? "blocked by the WebAssembly safety gate"
          : input.gate.reason
      }`;
  return syntheticDecision({
    call: input.call,
    ruleId,
    effect: input.gate.allowed ? "allow" : "deny",
    reason,
    gateReason: input.gate.reason,
    ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
    explain,
    maskOptions,
    policyVersion,
  });
}

/** Canonical deny used when the receipt/log write fails for the gate path. */
export function wasmGateAuditUnavailableDecision(
  input: WasmGateDecisionInput,
  message: string,
): GuardDecision {
  return syntheticDecision({
    call: input.call,
    ruleId: GUARD_AUDIT_UNAVAILABLE_RULE,
    effect: "deny",
    reason: `audit_unavailable: ${message}`,
    ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
    explain: input.explain ?? "fails",
    maskOptions: {
      ...(input.maskKeys !== undefined ? { maskKeys: input.maskKeys } : {}),
    },
    policyVersion:
      input.policyVersion ??
      wasmGatePolicyVersion({
        ...(input.wasmDigest !== undefined ? { wasmDigest: input.wasmDigest } : {}),
        ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
      }),
  });
}

/**
 * Evaluate-and-record: build the gate decision and append it to the decision
 * log, which emits the canonical `guard.decision` receipt when the log has a
 * signer. Mirrors `createGuardAdapter(...).enforce` exactly:
 *   - no log configured -> decision returned, `logged: false`
 *   - append/receipt failure -> allow downgrades to deny via
 *     `guard.audit_unavailable`; deny stays deny
 */
export async function enforceWasmGate(
  input: EnforceWasmGateInput,
): Promise<WasmGateEnforceResult> {
  const decision = buildWasmGateGuardDecision(input);
  if (!input.log) return { decision, logged: false };
  const module = input.module ?? WASM_GATE_MODULE;
  try {
    const record = await input.log.append({
      decision,
      call: input.call,
      module,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.callId !== undefined
        ? { callId: input.callId }
        : input.call.id !== undefined
          ? { callId: input.call.id }
          : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.approvalMode !== undefined ? { approvalMode: input.approvalMode } : {}),
      ...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
    });
    return { decision, logged: true, logRecord: record };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      decision:
        decision.effect === "deny"
          ? decision
          : wasmGateAuditUnavailableDecision(input, message),
      logged: false,
      auditError: message,
    };
  }
}

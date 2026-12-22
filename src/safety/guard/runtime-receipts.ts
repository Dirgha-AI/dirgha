/**
 * Runtime permission engine decision receipts.
 *
 * The synchronous runtime permission engines (`lokahi-runtime.ts`,
 * `headless-policy.ts`) return a plain `PermissionDecision`. That shape cannot
 * carry a receipt, so this bridge turns one such decision into the canonical
 * `GuardDecision` every other Guard module produces (same schema, same explain
 * trace, same masking) and appends it to the shared decision log. The log
 * emits the `guard.decision` receipt through the one signing path, so a
 * runtime permission verdict is offline-verifiable exactly like a rule-engine
 * or WASM gate verdict.
 *
 * Ownership: the synchronous `check` / `checkCall` methods never receipt.
 * Only the async `enforce*` methods on each engine call this bridge, exactly
 * once per evaluation. `createGuardAdapter(...).enforce` receipts GuardEngine
 * decisions and never calls the runtime engines, so one decision has exactly
 * one receipt owner.
 *
 * Write failure fails closed with the frozen `guard.audit_unavailable` rule
 * id: allow/ask downgrade to deny, an existing deny stays deny.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import type { DecisionAuditResolution } from "../decision-audit.js";
import type { PermissionDecision } from "../../tools/permission.js";
import { buildMaskedCallInputs } from "./call-inputs.js";
import type { GuardDecisionLog, GuardDecisionLogRecord } from "./decision-log.js";
import { buildGuardTrace } from "./explain.js";
import type { GuardMaskOptions } from "./masking.js";
import {
  GUARD_AUDIT_UNAVAILABLE_RULE,
  GUARD_DECISION_SCHEMA,
  type ExplainLevel,
  type GuardCall,
  type GuardDecision,
  type GuardEffect,
  type GuardTraceStep,
} from "./types.js";

/** Module name recorded for the runtime permission engine. */
export const RUNTIME_PERMISSION_MODULE = "lokahi-runtime";
/** Module name recorded for the headless (verify/ask) permission engine. */
export const HEADLESS_POLICY_MODULE = "headless-lokahi";

/**
 * Frozen rule ids for runtime permission decisions that carry no rule ids of
 * their own. They live in `GUARD_FROZEN_RULE_IDS` so scanners and docs can
 * enumerate them.
 */
export const RUNTIME_PERMISSION_RULE_ALLOW = "runtime_permission_allow";
export const RUNTIME_PERMISSION_RULE_ASK = "runtime_permission_ask";
export const RUNTIME_PERMISSION_RULE_DENY = "runtime_permission_deny";

/** Map a permission-seam decision onto the Guard effect vocabulary. */
export function permissionDecisionEffect(decision: PermissionDecision): GuardEffect {
  if (!decision.allowed) return "deny";
  return decision.requiresApproval ? "ask" : "allow";
}

/** Frozen fallback rule id for an effect with no engine-supplied rule ids. */
export function runtimePermissionRuleId(effect: GuardEffect): string {
  if (effect === "allow") return RUNTIME_PERMISSION_RULE_ALLOW;
  if (effect === "ask") return RUNTIME_PERMISSION_RULE_ASK;
  return RUNTIME_PERMISSION_RULE_DENY;
}

/**
 * Deterministic policy snapshot token for a runtime decision: commits to the
 * engine module, the verdict, the approval requirement and the sorted rule
 * ids. Never to a timestamp, so the same decision always yields the same
 * token.
 */
export function runtimePermissionPolicyVersion(input: {
  module: string;
  ruleIds: string[];
  effect: GuardEffect;
  requiresApproval: boolean;
}): string {
  const digest = sha256Hex(
    canonicalizeJcs({
      evaluator: input.module,
      effect: input.effect,
      requires_approval: input.requiresApproval,
      rule_ids: [...input.ruleIds].sort(),
    }),
  );
  return `runtime-permission.v1+${digest.slice(0, 16)}`;
}

export interface RuntimeDecisionInput {
  /** Decision returned by the synchronous runtime permission engine. */
  decision: PermissionDecision;
  /** Canonical call the decision answered. */
  call: GuardCall;
  /** Engine module name recorded in the trace and policy token. */
  module?: string;
  /** Whether the payload was evaluated in S2-critical mode. */
  isS2Critical?: boolean;
  explain?: ExplainLevel;
  maskKeys?: Array<string | RegExp>;
  /** Snapshot token override. Default derives from module + verdict + rules. */
  policyVersion?: string;
}

export interface RuntimeDecisionEnforceResult {
  /**
   * Permission-seam decision. Unchanged when the record was written; on an
   * audit failure an allow/ask downgrades to deny (`guard.audit_unavailable`)
   * and an existing deny stays deny.
   */
  decision: PermissionDecision;
  /** Canonical Guard decision the log record (and its receipt) commits to. */
  guardDecision: GuardDecision;
  /** True only when a decision-log record (and its receipt) was written. */
  logged: boolean;
  logRecord?: GuardDecisionLogRecord;
  auditError?: string;
}

export interface EnforceRuntimeDecisionInput extends RuntimeDecisionInput {
  log?: GuardDecisionLog;
  module: string;
  sessionId?: string;
  callId?: string;
  latencyMs?: number;
  mode?: string;
  approvalMode?: string;
  resolution?: DecisionAuditResolution;
}

function ruleIdsForDecision(
  decision: PermissionDecision,
  effect: GuardEffect,
): { ruleIds: string[]; decisiveRuleId: string } {
  const ids = [
    ...new Set(
      (decision.ruleIds ?? []).filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      ),
    ),
  ];
  if (ids.length === 0) {
    const fallback = runtimePermissionRuleId(effect);
    return { ruleIds: [fallback], decisiveRuleId: fallback };
  }
  // The engine lists its matching rules in precedence order; the first one is
  // the rule whose reason it reported.
  return { ruleIds: ids, decisiveRuleId: ids[0]! };
}

function syntheticDecision(params: {
  call: GuardCall;
  module: string;
  ruleIds: string[];
  decisiveRuleId: string;
  effect: GuardEffect;
  requiresApproval: boolean;
  reason: string;
  permission: PermissionDecision;
  isS2Critical?: boolean;
  explain: ExplainLevel;
  maskOptions: GuardMaskOptions;
  policyVersion: string;
}): GuardDecision {
  const { inputs, masking } = buildMaskedCallInputs(
    params.call,
    params.maskOptions,
    params.isS2Critical,
  );
  const observed: Record<string, unknown> = {
    tool: inputs.tool,
    action: inputs.action,
    target: inputs.target,
    evaluator: params.module,
    permission_allowed: params.permission.allowed,
    requires_approval: params.permission.requiresApproval,
  };
  if (params.permission.ruleIds !== undefined && params.permission.ruleIds.length > 0) {
    observed.engine_rule_ids = [...params.permission.ruleIds];
  }
  if (params.isS2Critical !== undefined) {
    observed.s2_critical = params.isS2Critical;
  }
  const step: GuardTraceStep = {
    ruleId: params.decisiveRuleId,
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
    decisiveRuleId: params.decisiveRuleId,
    ruleIds: params.ruleIds,
    allSteps: [step],
  });
  return {
    schemaVersion: GUARD_DECISION_SCHEMA,
    effect: params.effect,
    allowed: params.effect !== "deny",
    requiresApproval: params.effect === "ask",
    ruleIds: trace.ruleIds,
    reason: params.reason,
    policyVersion: params.policyVersion,
    trace,
  };
}

function maskOptionsFor(input: { maskKeys?: Array<string | RegExp> }): GuardMaskOptions {
  return {
    ...(input.maskKeys !== undefined ? { maskKeys: input.maskKeys } : {}),
  };
}

/**
 * Build the canonical Guard decision for a runtime permission verdict. The
 * engine's own rule ids are preserved when present; otherwise the frozen
 * `runtime_permission_*` id for the effect is used.
 */
export function buildRuntimeGuardDecision(input: RuntimeDecisionInput): GuardDecision {
  const effect = permissionDecisionEffect(input.decision);
  const module = input.module ?? RUNTIME_PERMISSION_MODULE;
  const { ruleIds, decisiveRuleId } = ruleIdsForDecision(input.decision, effect);
  const policyVersion =
    input.policyVersion ??
    runtimePermissionPolicyVersion({
      module,
      ruleIds,
      effect,
      requiresApproval: input.decision.requiresApproval,
    });
  return syntheticDecision({
    call: input.call,
    module,
    ruleIds,
    decisiveRuleId,
    effect,
    requiresApproval: input.decision.requiresApproval,
    reason: input.decision.reason,
    permission: input.decision,
    ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
    explain: input.explain ?? "fails",
    maskOptions: maskOptionsFor(input),
    policyVersion,
  });
}

/** Canonical deny used when the receipt/log write fails on the runtime path. */
export function runtimeAuditUnavailableDecision(
  input: RuntimeDecisionInput,
  message: string,
): GuardDecision {
  const ruleId = GUARD_AUDIT_UNAVAILABLE_RULE;
  const module = input.module ?? RUNTIME_PERMISSION_MODULE;
  const policyVersion =
    input.policyVersion ??
    runtimePermissionPolicyVersion({
      module,
      ruleIds: [ruleId],
      effect: "deny",
      requiresApproval: false,
    });
  return syntheticDecision({
    call: input.call,
    module,
    ruleIds: [ruleId],
    decisiveRuleId: ruleId,
    effect: "deny",
    requiresApproval: false,
    reason: `audit_unavailable: ${message}`,
    permission: {
      allowed: false,
      requiresApproval: false,
      reason: `audit_unavailable: ${message}`,
      ruleIds: [ruleId],
    },
    ...(input.isS2Critical !== undefined ? { isS2Critical: input.isS2Critical } : {}),
    explain: input.explain ?? "fails",
    maskOptions: maskOptionsFor(input),
    policyVersion,
  });
}

/**
 * Record one runtime permission decision: build the canonical Guard decision
 * and append it to the decision log, which emits the `guard.decision` receipt
 * when the log has a signer. Mirrors `enforceWasmGate` and
 * `createGuardAdapter(...).enforce` exactly:
 *   - no log configured -> decision returned, `logged: false`
 *   - append/receipt failure -> allow/ask downgrades to deny via
 *     `guard.audit_unavailable`; deny stays deny
 */
export async function enforceRuntimePermissionDecision(
  input: EnforceRuntimeDecisionInput,
): Promise<RuntimeDecisionEnforceResult> {
  const guardDecision = buildRuntimeGuardDecision(input);
  if (!input.log) {
    return { decision: input.decision, guardDecision, logged: false };
  }
  try {
    const record = await input.log.append({
      decision: guardDecision,
      call: input.call,
      module: input.module,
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
    return {
      decision: input.decision,
      guardDecision,
      logged: true,
      logRecord: record,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failed =
      guardDecision.effect === "deny"
        ? guardDecision
        : runtimeAuditUnavailableDecision(input, message);
    return {
      decision:
        guardDecision.effect === "deny"
          ? input.decision
          : {
              allowed: false,
              requiresApproval: false,
              reason: `audit_unavailable: ${message}`,
              ruleIds: [GUARD_AUDIT_UNAVAILABLE_RULE],
            },
      guardDecision: failed,
      logged: false,
      auditError: message,
    };
  }
}

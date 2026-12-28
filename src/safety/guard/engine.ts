/**
 * Dirgha Guard — one policy engine surface.
 *
 * `createGuard({ cwd }).check(call)` evaluates the canonical deny-wins
 * permission rule set and returns a deterministic decision with a hashed
 * explain trace. Malformed calls, invalid rule files and evaluation errors
 * all fail closed with frozen synthetic rule ids.
 */

import type { PermissionCheck } from "../../tools/permission.js";
import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import {
  DEFAULT_DENY_REASON,
  evaluatePermissionRulesDetailed,
  loadPermissionRules,
  type LoadedPermissionRules,
  type PermissionAction,
  type PermissionRule,
  type RuleEvaluationStep,
} from "../permission-rules.js";
import { buildGuardTrace } from "./explain.js";
import {
  DEFAULT_GUARD_TOOL_ALLOWLIST,
  GUARD_UNKNOWN_TOOL_RULE,
  isAllowedGuardTool,
} from "./tool-allowlist.js";
import {
  maskGuardRecord,
  type GuardMaskOptions,
} from "./masking.js";
import {
  EXPLAIN_LEVELS,
  GUARD_ACTIONS,
  GUARD_DECISION_SCHEMA,
  type ExplainLevel,
  type GuardAction,
  type GuardCall,
  type GuardDecision,
  type GuardMaskingSummary,
  type GuardTrace,
  type GuardTraceStep,
} from "./types.js";

export interface GuardEngineOptions {
  cwd: string;
  /** Pre-loaded rule set (tests / controllers). */
  loadedRules?: LoadedPermissionRules;
  /** Extra programmatic rules merged into the loaded set. */
  rules?: unknown[];
  userFile?: string;
  projectFile?: string;
  homeDir?: string;
  includeBuiltins?: boolean;
  /** Snapshot token override; defaults to a digest of the rule set. */
  policyVersion?: string;
  /** Tool allowlist; defaults to `DEFAULT_GUARD_TOOL_ALLOWLIST` (default-deny). */
  allowedTools?: readonly string[];
  maskKeys?: Array<string | RegExp>;
  maxStringLength?: number;
}

export interface GuardCheckOptions {
  /** Default "fails". */
  explain?: ExplainLevel;
  maskKeys?: Array<string | RegExp>;
}

export interface GuardEngine {
  readonly cwd: string;
  readonly policyVersion: string;
  readonly loadedRules: LoadedPermissionRules;
  readonly allowedTools: readonly string[];
  check(call: GuardCall, opts?: GuardCheckOptions): GuardDecision;
  explain(
    call: GuardCall,
    level: ExplainLevel,
    opts?: Omit<GuardCheckOptions, "explain">,
  ): GuardDecision;
  failClosed(
    call: GuardCall,
    ruleId: string,
    reason: string,
    opts?: GuardCheckOptions,
  ): GuardDecision;
}

function computePolicyVersion(loaded: LoadedPermissionRules): string {
  const rules = loaded.rules.map((rule: PermissionRule) => ({
    id: rule.id,
    action: rule.action,
    resource: rule.resource,
    effect: rule.effect,
    reason: rule.reason,
    source: rule.source,
    ...(rule.tools ? { tools: [...rule.tools].sort() } : {}),
    ...(rule.priority !== undefined ? { priority: rule.priority } : {}),
    ...(rule.conditions ? { conditions: rule.conditions } : {}),
  }));
  const digest = sha256Hex(
    canonicalizeJcs({ failClosed: loaded.failClosed, rules }),
  );
  return `permission-rules.v1+${digest.slice(0, 16)}`;
}

function normalizeExplain(level: ExplainLevel | undefined): ExplainLevel {
  return level && (EXPLAIN_LEVELS as readonly string[]).includes(level)
    ? level
    : "fails";
}

function buildInputs(
  call: GuardCall,
  maskOptions: GuardMaskOptions,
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
  const masked = maskGuardRecord(raw, maskOptions);
  return {
    inputs: masked.value,
    masking: { applied: masked.applied, redactions: masked.redactions },
  };
}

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

function observedOf(inputs: Record<string, unknown>): Record<string, unknown> {
  return {
    tool: inputs.tool,
    action: inputs.action,
    target: inputs.target,
  };
}

function syntheticStep(
  ruleId: string,
  reason: string,
  inputs: Record<string, unknown>,
): GuardTraceStep {
  return {
    ruleId,
    action: "*",
    effect: "deny",
    matched: true,
    source: "synthetic",
    reason,
    inputs,
    observed: observedOf(inputs),
  };
}

function ruleSteps(
  steps: RuleEvaluationStep[],
  inputs: Record<string, unknown>,
): GuardTraceStep[] {
  const observed = observedOf(inputs);
  return steps.map((step) => ({
    ruleId: step.rule.id,
    action: step.rule.action,
    effect: step.rule.effect,
    matched: step.matched,
    source: step.rule.source,
    index: step.index,
    resource: step.rule.resource,
    reason: step.rule.reason,
    inputs,
    observed,
  }));
}

export function createGuard(opts: GuardEngineOptions): GuardEngine {
  const loadedRules =
    opts.loadedRules ??
    loadPermissionRules({
      cwd: opts.cwd,
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      ...(opts.userFile !== undefined ? { userFile: opts.userFile } : {}),
      ...(opts.projectFile !== undefined ? { projectFile: opts.projectFile } : {}),
      ...(opts.includeBuiltins !== undefined ? { includeBuiltins: opts.includeBuiltins } : {}),
      ...(opts.rules !== undefined ? { extraRules: opts.rules } : {}),
    });
  const policyVersion = opts.policyVersion ?? computePolicyVersion(loadedRules);
  const allowedTools = opts.allowedTools ?? DEFAULT_GUARD_TOOL_ALLOWLIST;
  const baseMaskOptions: GuardMaskOptions = {
    ...(opts.maskKeys ? { maskKeys: opts.maskKeys } : {}),
    ...(opts.maxStringLength !== undefined ? { maxStringLength: opts.maxStringLength } : {}),
  };

  const maskOptionsFor = (checkOpts?: GuardCheckOptions): GuardMaskOptions => ({
    ...baseMaskOptions,
    ...(checkOpts?.maskKeys
      ? { maskKeys: [...(baseMaskOptions.maskKeys ?? []), ...checkOpts.maskKeys] }
      : {}),
  });

  const buildDecision = (params: {
    effect: "allow" | "ask" | "deny";
    allowed: boolean;
    requiresApproval: boolean;
    ruleIds: string[];
    reason: string;
    decisiveRuleId: string;
    inputs: Record<string, unknown>;
    masking: GuardMaskingSummary;
    allSteps: GuardTraceStep[];
    level: ExplainLevel;
  }): GuardDecision => {
    const trace: GuardTrace = buildGuardTrace({
      level: params.level,
      inputs: params.inputs,
      masking: params.masking,
      decisiveRuleId: params.decisiveRuleId,
      ruleIds: params.ruleIds,
      allSteps: params.allSteps,
    });
    return {
      schemaVersion: GUARD_DECISION_SCHEMA,
      effect: params.effect,
      allowed: params.allowed,
      requiresApproval: params.requiresApproval,
      ruleIds: trace.ruleIds,
      reason: params.reason,
      policyVersion,
      trace,
    };
  };

  const failClosed = (
    call: GuardCall,
    ruleId: string,
    reason: string,
    checkOpts?: GuardCheckOptions,
  ): GuardDecision => {
    const level = normalizeExplain(checkOpts?.explain);
    const { inputs, masking } = buildInputs(call, maskOptionsFor(checkOpts));
    const step = syntheticStep(ruleId, reason, inputs);
    return buildDecision({
      effect: "deny",
      allowed: false,
      requiresApproval: false,
      ruleIds: [ruleId],
      reason,
      decisiveRuleId: ruleId,
      inputs,
      masking,
      allSteps: [step],
      level,
    });
  };

  const check = (call: GuardCall, checkOpts?: GuardCheckOptions): GuardDecision => {
    const level = normalizeExplain(checkOpts?.explain);
    const { inputs, masking } = buildInputs(call, maskOptionsFor(checkOpts));
    const issues = validateCall(call);
    if (issues.length > 0) {
      const reason = `guard.invalid_call: ${issues.join("; ")}`;
      const step = syntheticStep("guard.invalid_call", reason, inputs);
      return buildDecision({
        effect: "deny",
        allowed: false,
        requiresApproval: false,
        ruleIds: ["guard.invalid_call"],
        reason,
        decisiveRuleId: "guard.invalid_call",
        inputs,
        masking,
        allSteps: [step],
        level,
      });
    }

    try {
      const critical =
        call.metadata &&
        typeof call.metadata === "object" &&
        typeof call.metadata.critical === "boolean"
          ? call.metadata.critical
          : undefined;
      const req: PermissionCheck = {
        tool: call.tool.trim(),
        action: call.action as PermissionCheck["action"],
        target: call.target,
        ...(critical !== undefined ? { critical } : {}),
      };
      const detailed = evaluatePermissionRulesDetailed(loadedRules.rules, req, {
        cwd: opts.cwd,
        ...(loadedRules.failClosed ? { errors: loadedRules.errors } : {}),
      });
      const steps = ruleSteps(detailed.steps, inputs);

      if (detailed.special === "invalid_rules") {
        const reason = detailed.decision.reason;
        const step = syntheticStep("invalid_permission_rule", reason, inputs);
        return buildDecision({
          effect: "deny",
          allowed: false,
          requiresApproval: false,
          ruleIds: ["invalid_permission_rule"],
          reason,
          decisiveRuleId: "invalid_permission_rule",
          inputs,
          masking,
          allSteps: [step],
          level,
        });
      }
      if (detailed.special === "audit_credential") {
        const reason = detailed.decision.reason;
        const step = syntheticStep("audit-credential-protected", reason, inputs);
        return buildDecision({
          effect: "deny",
          allowed: false,
          requiresApproval: false,
          ruleIds: ["audit-credential-protected"],
          reason,
          decisiveRuleId: "audit-credential-protected",
          inputs,
          masking,
          allSteps: [step],
          level,
        });
      }
      if (detailed.special === "default_deny") {
        const reason = detailed.decision.reason || DEFAULT_DENY_REASON;
        const step = syntheticStep("guard.default_deny", reason, inputs);
        return buildDecision({
          effect: "deny",
          allowed: false,
          requiresApproval: false,
          ruleIds: ["guard.default_deny"],
          reason,
          decisiveRuleId: "guard.default_deny",
          inputs,
          masking,
          allSteps: [...steps, step],
          level,
        });
      }

      const decision = detailed.decision;
      if (decision.effect !== "deny" && !isAllowedGuardTool(call.tool, allowedTools)) {
        const toolName = call.tool.trim();
        const reason = `${GUARD_UNKNOWN_TOOL_RULE}: tool "${toolName}" is not in the allowlist`;
        const step = syntheticStep(GUARD_UNKNOWN_TOOL_RULE, reason, inputs);
        return buildDecision({
          effect: "deny",
          allowed: false,
          requiresApproval: false,
          ruleIds: [GUARD_UNKNOWN_TOOL_RULE],
          reason,
          decisiveRuleId: GUARD_UNKNOWN_TOOL_RULE,
          inputs,
          masking,
          allSteps: [...steps, step],
          level,
        });
      }
      const decisive = detailed.primaryRuleId ?? "guard.default_deny";
      const ruleIds = decision.ruleIds.length > 0 ? decision.ruleIds : [decisive];
      return buildDecision({
        effect: decision.effect,
        allowed: decision.allowed,
        requiresApproval: decision.requiresApproval,
        ruleIds,
        reason: decision.reason,
        decisiveRuleId: decisive,
        inputs,
        masking,
        allSteps: steps,
        level,
      });
    } catch (err) {
      const reason = `guard.evaluation_error: ${err instanceof Error ? err.message : String(err)}`;
      const step = syntheticStep("guard.evaluation_error", reason, inputs);
      return buildDecision({
        effect: "deny",
        allowed: false,
        requiresApproval: false,
        ruleIds: ["guard.evaluation_error"],
        reason,
        decisiveRuleId: "guard.evaluation_error",
        inputs,
        masking,
        allSteps: [step],
        level,
      });
    }
  };

  return {
    cwd: opts.cwd,
    policyVersion,
    loadedRules,
    allowedTools,
    check,
    explain(call, level, checkOpts) {
      return check(call, { ...checkOpts, explain: level });
    },
    failClosed,
  };
}

export function isGuardAction(value: unknown): value is GuardAction {
  return typeof value === "string" && (GUARD_ACTIONS as readonly string[]).includes(value);
}

export type { PermissionAction };

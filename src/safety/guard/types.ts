/**
 * Dirgha Guard — canonical decision vocabulary.
 *
 * One policy-engine surface for every Dirgha module: deny-wins effects,
 * deterministic explain traces, and a versioned hash-chained decision log.
 * Rule ids are frozen strings; changing an id is a schema change.
 */

import type { PermissionAction, PermissionEffect, RuleSource } from "../permission-rules.js";

export const GUARD_DECISION_SCHEMA = "dirgha.guard.decision.v1" as const;
export const GUARD_EXPLAIN_SCHEMA = "dirgha.guard.explain.v1" as const;
export const GUARD_DECISION_LOG_SCHEMA = "dirgha.guard.decision-log.v1" as const;

/** Synthetic fail-closed rule id shared by every Guard audit path. */
export const GUARD_AUDIT_UNAVAILABLE_RULE = "guard.audit_unavailable" as const;

export type GuardEffect = PermissionEffect;
export type GuardAction = Exclude<PermissionAction, "*">;

export const GUARD_ACTIONS: readonly GuardAction[] = [
  "read",
  "write",
  "edit",
  "delete",
  "exec",
  "network",
  "spend",
  "question",
  "doom_loop",
] as const;

export type ExplainLevel = "notes" | "fails" | "full";

export const EXPLAIN_LEVELS: readonly ExplainLevel[] = ["notes", "fails", "full"] as const;

/**
 * Frozen rule ids. Built-in permission rule ids plus synthetic fail-closed
 * ids emitted by Guard itself. Tests pin this list; docs/GUARD.md documents it.
 */
export const GUARD_FROZEN_RULE_IDS = [
  "audit-credential-protected",
  "secret-isolation",
  "exec-outside-workspace",
  "exec-outside-workspace-write",
  "exec-exfil",
  "exec-shutdown",
  "exec-git-reset-hard",
  "exec-absolute-outside-workspace",
  "read-inside-cwd",
  "read-outside-cwd",
  "read-absolute-outside-workspace",
  "write-inside-cwd",
  "write-outside-cwd",
  "edit-inside-cwd",
  "edit-outside-cwd",
  "delete",
  "exec-danger-force",
  "exec-default",
  "network-default",
  "question-default",
  "doom-loop-default",
  "invalid_permission_rule",
  "guard.default_deny",
  "guard.invalid_call",
  "guard.unknown_tool",
  "guard.evaluation_error",
  "guard.audit_unavailable",
  "lokahi_gate_allow",
  "lokahi_gate_denied",
  "lokahi_gate_unavailable",
  "runtime_permission_allow",
  "runtime_permission_ask",
  "runtime_permission_deny",
] as const;

export type GuardFrozenRuleId = (typeof GUARD_FROZEN_RULE_IDS)[number];

/**
 * Normalized call passed to the engine. Adapters translate module-specific
 * payloads (tool calls, MCP arguments, mail/clinical intents) into this shape.
 */
export interface GuardCall {
  id?: string;
  tool: string;
  action: GuardAction | (string & {});
  target: string;
  /** Original tool arguments; masked before they enter any trace or log. */
  inputs?: Record<string, unknown>;
  actor?: string;
  metadata?: Record<string, unknown>;
}

export interface GuardTraceStep {
  ruleId: string;
  action: PermissionAction;
  effect: GuardEffect;
  matched: boolean;
  source: RuleSource | "synthetic";
  /** Present at `full` level only. */
  index?: number;
  resource?: string;
  reason?: string;
  inputs?: Record<string, unknown>;
  observed?: Record<string, unknown>;
}

export interface GuardMaskingSummary {
  applied: boolean;
  redactions: number;
}

export interface GuardTrace {
  schemaVersion: typeof GUARD_EXPLAIN_SCHEMA;
  level: ExplainLevel;
  decisiveRuleId: string;
  ruleIds: string[];
  /** Masked, key-sorted call inputs. */
  inputs: Record<string, unknown>;
  /** SHA-256 over the RFC 8785 canonical form of `inputs`. */
  inputsDigest: string;
  masking: GuardMaskingSummary;
  steps: GuardTraceStep[];
  /** SHA-256 over the RFC 8785 canonical trace without traceHash/traceId. */
  traceHash: string;
  /** "sha256:" + SHA-256 over the canonical trace including traceHash. */
  traceId: string;
}

export interface GuardDecision {
  schemaVersion: typeof GUARD_DECISION_SCHEMA;
  effect: GuardEffect;
  allowed: boolean;
  requiresApproval: boolean;
  ruleIds: string[];
  reason: string;
  /** Snapshot token: pins the rule set used for this decision. */
  policyVersion: string;
  trace: GuardTrace;
}

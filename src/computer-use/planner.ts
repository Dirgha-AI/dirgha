/**
 * Standalone, inert computer-use planner spike.
 *
 * This module deliberately has no tool registration, OS automation dependency,
 * input injection, screen capture, or network access. It turns an explicit
 * high-level goal plus an injected observer snapshot into a deterministic,
 * digest-bound plan and evaluates the narrow policy required by this spike.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  sha256Hex,
} from "../evidence/canonical.js";

export const COMPUTER_USE_PLAN_SCHEMA = "dirgha.computer-use-plan/1" as const;
export const COMPUTER_USE_ENV = "DIRGHA_COMPUTER_USE";
export const COMPUTER_USE_KILL_SWITCH_ENV = "DIRGHA_COMPUTER_USE_KILL_SWITCH";

export type Sha256Digest = `sha256:${string}`;
export type ActionKind = "observe" | "move" | "click" | "type" | "key" | "scroll";
export type RiskLevel = "low" | "medium" | "high";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A target observed by the injected observer. Digests are supplied by that observer. */
export interface Target {
  readonly id: string;
  readonly digest: Sha256Digest;
  readonly label?: string;
  readonly aliases?: readonly string[];
  readonly bounds?: Bounds;
}

/** Immutable-by-contract observer input. The planner never obtains a screen itself. */
export interface ObserverSnapshot {
  readonly digest: Sha256Digest;
  readonly targets: readonly Target[];
}

export type Action =
  | { readonly kind: "observe" }
  | { readonly kind: "move" }
  | { readonly kind: "click"; readonly button?: "left" | "right" }
  | { readonly kind: "type"; readonly text: string }
  | { readonly kind: "key"; readonly keys: readonly string[] }
  | { readonly kind: "scroll"; readonly deltaX: number; readonly deltaY: number };

export interface Step {
  readonly id: string;
  readonly action: Action;
  readonly target: Target;
  readonly rationale: string;
  readonly risk: RiskLevel;
  /** False only for observe. Every non-observe step must be true. */
  readonly requiresApproval: boolean;
}

/**
 * Explicit goals supported by the deterministic planner. Free-form natural
 * language is intentionally not parsed: an unsupported or ambiguous request
 * must fail closed rather than be interpreted heuristically.
 */
export type PlannerGoal =
  | { readonly action: "observe" | "move"; readonly target: string; readonly rationale?: string }
  | {
      readonly action: "click";
      readonly target: string;
      readonly button?: "left" | "right";
      readonly rationale?: string;
    }
  | { readonly action: "type"; readonly target: string; readonly text: string; readonly rationale?: string }
  | { readonly action: "key"; readonly target: string; readonly keys: readonly string[]; readonly rationale?: string }
  | {
      readonly action: "scroll";
      readonly target: string;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly rationale?: string;
    };

export type UnsignedPlan = Omit<Plan, "digest">;

export interface Plan {
  readonly schema: typeof COMPUTER_USE_PLAN_SCHEMA;
  readonly goal: PlannerGoal;
  readonly snapshotDigest: Sha256Digest;
  readonly steps: readonly Step[];
  readonly digest: Sha256Digest;
}

export type PlannerErrorCode =
  | "INVALID_SNAPSHOT"
  | "INVALID_GOAL"
  | "UNKNOWN_TARGET"
  | "AMBIGUOUS_TARGET"
  | "INVALID_PLAN";

export class PlannerError extends Error {
  readonly code: PlannerErrorCode;

  constructor(code: PlannerErrorCode, message: string) {
    super(message);
    this.name = "PlannerError";
    this.code = code;
  }
}

const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const ISO_TIMESTAMP_WITH_TZ_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;
const ACTION_KINDS = new Set<ActionKind>([
  "observe",
  "move",
  "click",
  "type",
  "key",
  "scroll",
]);
const RISK_LEVELS = new Set<RiskLevel>(["low", "medium", "high"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256Digest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function invalidSnapshot(message: string): never {
  throw new PlannerError("INVALID_SNAPSHOT", message);
}

function invalidGoal(message: string): never {
  throw new PlannerError("INVALID_GOAL", message);
}

function invalidPlan(message: string): never {
  throw new PlannerError("INVALID_PLAN", message);
}

function validateBounds(value: unknown, path: string, fail: (message: string) => never): void {
  if (!isRecord(value)) fail(`${path} must be an object`);
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) {
    fail(`${path}.x and ${path}.y must be finite numbers`);
  }
  if (!isFiniteNumber(value.width) || !isFiniteNumber(value.height) || value.width < 0 || value.height < 0) {
    fail(`${path}.width and ${path}.height must be finite non-negative numbers`);
  }
}

function validateTarget(value: unknown, path: string, fail: (message: string) => never): asserts value is Target {
  if (!isRecord(value)) fail(`${path} must be an object`);
  if (!isNonEmptyString(value.id)) fail(`${path}.id must be a non-empty string`);
  if (!isSha256Digest(value.digest)) fail(`${path}.digest must be a sha256 digest`);
  if (value.label !== undefined && !isNonEmptyString(value.label)) {
    fail(`${path}.label must be a non-empty string when present`);
  }
  if (value.aliases !== undefined) {
    if (!Array.isArray(value.aliases) || !value.aliases.every(isNonEmptyString)) {
      fail(`${path}.aliases must be an array of non-empty strings`);
    }
  }
  if (value.bounds !== undefined) validateBounds(value.bounds, `${path}.bounds`, fail);
}

function validateSnapshot(value: unknown): asserts value is ObserverSnapshot {
  if (!isRecord(value)) invalidSnapshot("observer snapshot must be an object");
  if (!isSha256Digest(value.digest)) invalidSnapshot("snapshot.digest must be a sha256 digest");
  if (!Array.isArray(value.targets)) invalidSnapshot("snapshot.targets must be an array");

  const ids = new Set<string>();
  const digests = new Set<string>();
  for (const [index, target] of value.targets.entries()) {
    validateTarget(target, `snapshot.targets[${index}]`, invalidSnapshot);
    if (ids.has(target.id)) invalidSnapshot(`duplicate target id: ${target.id}`);
    if (digests.has(target.digest)) invalidSnapshot(`duplicate target digest: ${target.digest}`);
    ids.add(target.id);
    digests.add(target.digest);
  }
}

function validateGoal(value: unknown): asserts value is PlannerGoal {
  if (!isRecord(value)) invalidGoal("goal must be an object");
  if (typeof value.action !== "string" || !ACTION_KINDS.has(value.action as ActionKind)) {
    invalidGoal(`unsupported goal action: ${String(value.action)}`);
  }
  if (!isNonEmptyString(value.target)) invalidGoal("goal.target must be a non-empty string");
  if (value.rationale !== undefined && !isNonEmptyString(value.rationale)) {
    invalidGoal("goal.rationale must be a non-empty string when present");
  }

  switch (value.action) {
    case "observe":
    case "move":
      break;
    case "click":
      if (value.button !== undefined && value.button !== "left" && value.button !== "right") {
        invalidGoal("goal.button must be left or right");
      }
      break;
    case "type":
      if (typeof value.text !== "string" || value.text.length === 0) {
        invalidGoal("goal.text must be a non-empty string");
      }
      break;
    case "key":
      if (!Array.isArray(value.keys) || value.keys.length === 0 || !value.keys.every(isNonEmptyString)) {
        invalidGoal("goal.keys must be a non-empty array of non-empty strings");
      }
      break;
    case "scroll":
      if (!isFiniteNumber(value.deltaX) || !isFiniteNumber(value.deltaY)) {
        invalidGoal("goal.deltaX and goal.deltaY must be finite numbers");
      }
      if (value.deltaX === 0 && value.deltaY === 0) {
        invalidGoal("scroll goal must have a non-zero delta");
      }
      break;
  }
}

function validateAction(value: unknown, path: string): asserts value is Action {
  if (!isRecord(value)) invalidPlan(`${path} must be an object`);
  if (typeof value.kind !== "string" || !ACTION_KINDS.has(value.kind as ActionKind)) {
    invalidPlan(`${path}.kind is unsupported`);
  }

  switch (value.kind) {
    case "observe":
    case "move":
      break;
    case "click":
      if (value.button !== undefined && value.button !== "left" && value.button !== "right") {
        invalidPlan(`${path}.button must be left or right`);
      }
      break;
    case "type":
      if (typeof value.text !== "string" || value.text.length === 0) {
        invalidPlan(`${path}.text must be a non-empty string`);
      }
      break;
    case "key":
      if (!Array.isArray(value.keys) || value.keys.length === 0 || !value.keys.every(isNonEmptyString)) {
        invalidPlan(`${path}.keys must be a non-empty array of non-empty strings`);
      }
      break;
    case "scroll":
      if (!isFiniteNumber(value.deltaX) || !isFiniteNumber(value.deltaY)) {
        invalidPlan(`${path}.deltaX and ${path}.deltaY must be finite numbers`);
      }
      if (value.deltaX === 0 && value.deltaY === 0) {
        invalidPlan(`${path} scroll delta must be non-zero`);
      }
      break;
  }
}

/** SHA-256 over the RFC 8785 canonical plan, excluding the digest itself. */
export function computePlanDigest(plan: UnsignedPlan): Sha256Digest {
  return `sha256:${sha256Hex(canonicalizeJcs(plan))}`;
}

/** SHA-256 over the RFC 8785 canonical step. */
export function computeStepDigest(step: Step): Sha256Digest {
  return `sha256:${sha256Hex(canonicalizeJcs(step))}`;
}

function resolveTarget(snapshot: ObserverSnapshot, query: string): Target {
  const matches = snapshot.targets.filter((target) =>
    target.id === query
    || target.label === query
    || (target.aliases ?? []).includes(query),
  );
  if (matches.length === 0) {
    throw new PlannerError("UNKNOWN_TARGET", `unknown target: ${query}`);
  }
  if (matches.length > 1) {
    throw new PlannerError(
      "AMBIGUOUS_TARGET",
      `ambiguous target "${query}" matches: ${matches.map((target) => target.id).join(", ")}`,
    );
  }
  return matches[0];
}

function normalizeTarget(target: Target): Target {
  return {
    id: target.id,
    digest: target.digest,
    ...(target.label !== undefined ? { label: target.label } : {}),
    ...(target.aliases !== undefined ? { aliases: [...target.aliases] } : {}),
    ...(target.bounds !== undefined ? { bounds: { ...target.bounds } } : {}),
  };
}

function normalizeGoal(goal: PlannerGoal): PlannerGoal {
  const rationale = goal.rationale !== undefined ? { rationale: goal.rationale } : {};
  switch (goal.action) {
    case "observe":
    case "move":
      return { action: goal.action, target: goal.target, ...rationale };
    case "click":
      return {
        action: goal.action,
        target: goal.target,
        ...(goal.button !== undefined ? { button: goal.button } : {}),
        ...rationale,
      };
    case "type":
      return { action: goal.action, target: goal.target, text: goal.text, ...rationale };
    case "key":
      return { action: goal.action, target: goal.target, keys: [...goal.keys], ...rationale };
    case "scroll":
      return {
        action: goal.action,
        target: goal.target,
        deltaX: goal.deltaX,
        deltaY: goal.deltaY,
        ...rationale,
      };
  }
}

function actionFromGoal(goal: PlannerGoal): Action {
  switch (goal.action) {
    case "observe":
      return { kind: "observe" };
    case "move":
      return { kind: "move" };
    case "click":
      return { kind: "click", ...(goal.button ? { button: goal.button } : {}) };
    case "type":
      return { kind: "type", text: goal.text };
    case "key":
      return { kind: "key", keys: [...goal.keys] };
    case "scroll":
      return { kind: "scroll", deltaX: goal.deltaX, deltaY: goal.deltaY };
  }
}

function riskForAction(kind: ActionKind): RiskLevel {
  switch (kind) {
    case "observe":
    case "move":
    case "scroll":
      return "low";
    case "click":
      return "medium";
    case "type":
    case "key":
      return "high";
  }
}

function defaultRationale(goal: PlannerGoal, target: Target): string {
  const name = target.label ?? target.id;
  switch (goal.action) {
    case "observe":
      return `Observe target "${name}" without changing computer state.`;
    case "move":
      return `Move the pointer to target "${name}" without clicking.`;
    case "click":
      return `Click target "${name}" after explicit plan approval.`;
    case "type":
      return `Type the approved text into target "${name}".`;
    case "key":
      return `Send the approved key sequence to target "${name}".`;
    case "scroll":
      return `Scroll target "${name}" by the approved delta.`;
  }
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

/**
 * Build a deterministic plan from an explicit goal and an injected snapshot.
 * Every non-observe plan starts with an observe step. Unknown or ambiguous
 * targets throw before a plan (and therefore an approvable digest) exists.
 */
export function planComputerUse(goal: PlannerGoal, snapshot: ObserverSnapshot): Plan {
  validateSnapshot(snapshot);
  validateGoal(goal);
  const target = resolveTarget(snapshot, goal.target);
  const goalSnapshot = normalizeGoal(goal);
  const targetSnapshot = normalizeTarget(target);

  const observeStep: Step = {
    id: "step-1-observe",
    action: { kind: "observe" },
    target: targetSnapshot,
    rationale: goal.action === "observe"
      ? (goal.rationale ?? defaultRationale(goal, target))
      : `Observe target "${target.label ?? target.id}" before ${goal.action}.`,
    risk: "low",
    requiresApproval: false,
  };

  const steps: Step[] = [observeStep];
  if (goal.action !== "observe") {
    steps.push({
      id: `step-2-${goal.action}`,
      action: actionFromGoal(goal),
      target: targetSnapshot,
      rationale: goal.rationale ?? defaultRationale(goal, target),
      risk: riskForAction(goal.action),
      requiresApproval: true,
    });
  }

  const unsigned: UnsignedPlan = {
    schema: COMPUTER_USE_PLAN_SCHEMA,
    goal: goalSnapshot,
    snapshotDigest: snapshot.digest,
    steps,
  };
  return deepFreeze({ ...unsigned, digest: computePlanDigest(unsigned) });
}

/** Validate the complete plan and recompute its digest before any policy use. */
export function validatePlan(value: unknown): asserts value is Plan {
  if (!isRecord(value)) invalidPlan("plan must be an object");
  if (value.schema !== COMPUTER_USE_PLAN_SCHEMA) invalidPlan("unsupported plan schema");
  try {
    validateGoal(value.goal);
  } catch (error) {
    invalidPlan(error instanceof Error ? error.message : "invalid plan goal");
  }
  if (!isSha256Digest(value.snapshotDigest)) invalidPlan("plan.snapshotDigest must be a sha256 digest");
  if (!Array.isArray(value.steps) || value.steps.length === 0) invalidPlan("plan.steps must be non-empty");
  if (!isSha256Digest(value.digest)) invalidPlan("plan.digest must be a sha256 digest");

  const ids = new Set<string>();
  for (const [index, step] of value.steps.entries()) {
    const path = `plan.steps[${index}]`;
    if (!isRecord(step)) invalidPlan(`${path} must be an object`);
    if (!isNonEmptyString(step.id)) invalidPlan(`${path}.id must be a non-empty string`);
    if (ids.has(step.id)) invalidPlan(`duplicate step id: ${step.id}`);
    ids.add(step.id);
    validateAction(step.action, `${path}.action`);
    validateTarget(step.target, `${path}.target`, invalidPlan);
    if (!isNonEmptyString(step.rationale)) invalidPlan(`${path}.rationale must be a non-empty string`);
    if (typeof step.risk !== "string" || !RISK_LEVELS.has(step.risk as RiskLevel)) {
      invalidPlan(`${path}.risk is unsupported`);
    }
    if (typeof step.requiresApproval !== "boolean") {
      invalidPlan(`${path}.requiresApproval must be a boolean`);
    }
    if (step.action.kind === "observe" && step.requiresApproval) {
      invalidPlan(`${path}: observe steps cannot require approval`);
    }
    if (step.action.kind !== "observe" && !step.requiresApproval) {
      invalidPlan(`${path}: non-observe steps must require approval`);
    }
  }

  if (value.steps[0].action.kind !== "observe") {
    invalidPlan("plan must begin with an observe step");
  }

  const { digest, ...unsigned } = value;
  if (computePlanDigest(unsigned as UnsignedPlan) !== digest) {
    invalidPlan("plan digest mismatch");
  }
}

/** Approval capability bound to one exact plan digest and one expiry instant. */
export interface ApprovalToken {
  readonly planDigest: Sha256Digest;
  readonly expiresAt: string;
  readonly approvedBy?: string;
}

export type PolicyDenyReason =
  | "invalid_plan"
  | "invalid_step"
  | "disabled"
  | "kill_switch"
  | "kill_switch_unavailable"
  | "approval_required"
  | "approval_digest_mismatch"
  | "approval_malformed"
  | "approval_expired"
  | "clock_unavailable";

export type PolicyDecision =
  | { readonly allowed: true; readonly reason: "observe_allowed" | "approved" }
  | { readonly allowed: false; readonly reason: PolicyDenyReason; readonly message: string };

export interface ComputerUsePolicyOptions {
  /** Defaults to process.env. Injectable so tests and hosts stay deterministic. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Host-owned emergency stop. Throwing or returning true refuses actuation. */
  readonly killSwitch?: () => boolean;
  /** Defaults to Date.now(). Injectable for deterministic expiry tests. */
  readonly now?: () => number;
}

export interface ComputerUsePolicy {
  evaluate(plan: Plan, step: Step, approvalToken?: ApprovalToken): PolicyDecision;
}

function deny(reason: PolicyDenyReason, message: string): PolicyDecision {
  return { allowed: false, reason, message };
}

/**
 * Narrow spike policy: observe is non-actuating and allowed; every other action
 * is default-deny until the exact opt-in, kill switch, and unexpired digest-
 * bound approval checks all pass. The check runs on every evaluation.
 */
export function createComputerUsePolicy(options: ComputerUsePolicyOptions = {}): ComputerUsePolicy {
  const env = options.env ?? process.env;

  return {
    evaluate(plan, step, approvalToken) {
      try {
        validatePlan(plan);
      } catch (error) {
        return deny(
          "invalid_plan",
          error instanceof Error ? error.message : "plan validation failed",
        );
      }

      let stepMatches = false;
      try {
        const candidate = plan.steps.find((entry) => entry.id === step?.id);
        stepMatches = Boolean(
          candidate
          && computeStepDigest(candidate) === computeStepDigest(step),
        );
      } catch {
        stepMatches = false;
      }
      if (!stepMatches) return deny("invalid_step", "step is not part of the validated plan");

      if (step.action.kind === "observe") {
        return { allowed: true, reason: "observe_allowed" };
      }

      if (env[COMPUTER_USE_ENV] !== "1") {
        return deny("disabled", `${COMPUTER_USE_ENV} must equal 1`);
      }

      let killed = false;
      try {
        killed = env[COMPUTER_USE_KILL_SWITCH_ENV] === "1"
          || (options.killSwitch?.() ?? false);
      } catch {
        return deny("kill_switch_unavailable", "kill-switch check failed");
      }
      if (killed) return deny("kill_switch", "computer-use kill switch is engaged");

      if (!approvalToken) return deny("approval_required", "an approved plan digest is required");
      if (approvalToken.planDigest !== plan.digest) {
        return deny("approval_digest_mismatch", "approval is bound to a different plan digest");
      }

      let now: number;
      try {
        now = options.now?.() ?? Date.now();
      } catch {
        return deny("clock_unavailable", "approval clock is unavailable");
      }
      if (!Number.isFinite(now)) {
        return deny("clock_unavailable", "approval clock returned a non-finite value");
      }
      if (typeof approvalToken.expiresAt !== "string"
        || !ISO_TIMESTAMP_WITH_TZ_RE.test(approvalToken.expiresAt.trim())) {
        return deny("approval_malformed", "approval expiresAt must be a timezone-aware ISO-8601 timestamp");
      }
      const expiresAt = Date.parse(approvalToken.expiresAt);
      if (!Number.isFinite(expiresAt)) {
        return deny("approval_malformed", "approval expiresAt must be an ISO-8601 timestamp");
      }
      if (expiresAt <= now) return deny("approval_expired", "approval has expired");

      return { allowed: true, reason: "approved" };
    },
  };
}

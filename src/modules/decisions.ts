/**
 * Canonical module decisions and most-restrictive composition.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type Decision = "ALLOW" | "DENY" | "INDETERMINATE" | "ESCALATE";

export const DECISIONS: readonly Decision[] = Object.freeze([
  "ALLOW",
  "DENY",
  "INDETERMINATE",
  "ESCALATE",
]);

const RESTRICTIVENESS: Readonly<Record<Decision, number>> = Object.freeze({
  ALLOW: 0,
  ESCALATE: 1,
  INDETERMINATE: 2,
  DENY: 3,
});

const LEGACY_ALLOW = new Set(["compliant", "allow"]);
const LEGACY_DENY = new Set(["forbidden", "deny", "refuse"]);
const LEGACY_ESCALATE = new Set([
  "escalate",
  "require_ed25519_approval",
  "require_approval",
  "approval_required",
]);
const LEGACY_INDETERMINATE = new Set([
  "timeout",
  "timed_out",
  "unknown",
  "malformed",
  "missing",
  "unavailable",
  "error",
  "indeterminate",
  "not_checked",
]);

export function isDecision(value: unknown): value is Decision {
  return typeof value === "string" && DECISIONS.includes(value as Decision);
}

/**
 * Bridge legacy adapter verdicts into the four canonical decisions.
 *
 * Module beforeAction responses themselves must already use a canonical
 * decision; this mapper is for adapters at the module boundary.
 */
export function mapDecision(input: unknown): Decision {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "INDETERMINATE";
  }

  const record = input as Record<string, unknown>;
  if (isDecision(record.value)) return record.value;

  const value = typeof record.value === "string" ? record.value.toLowerCase() : "";
  if (LEGACY_ALLOW.has(value)) return "ALLOW";
  if (LEGACY_DENY.has(value)) return "DENY";
  if (LEGACY_ESCALATE.has(value)) return "ESCALATE";
  if (LEGACY_INDETERMINATE.has(value)) return "INDETERMINATE";

  if (value === "clamped") {
    return record.rewritten === true && record.reEvaluated === true
      ? "ALLOW"
      : "ESCALATE";
  }

  return "INDETERMINATE";
}

/**
 * Compose decisions using DENY > INDETERMINATE > ESCALATE > ALLOW.
 * Empty input and unknown values fail closed to INDETERMINATE.
 */
export function composeDecisions(decisions: readonly unknown[]): Decision {
  if (!Array.isArray(decisions) || decisions.length === 0) {
    return "INDETERMINATE";
  }

  let result: Decision = "ALLOW";
  for (const decision of decisions) {
    if (!isDecision(decision)) return "INDETERMINATE";
    if (RESTRICTIVENESS[decision] > RESTRICTIVENESS[result]) {
      result = decision;
    }
  }
  return result;
}

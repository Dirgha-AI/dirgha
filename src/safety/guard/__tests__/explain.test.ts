import { describe, expect, it } from "vitest";
import {
  buildGuardTrace,
  selectTraceSteps,
  verifyGuardTrace,
} from "../explain.js";
import { GUARD_EXPLAIN_SCHEMA, type GuardTraceStep } from "../types.js";

const STEPS: GuardTraceStep[] = [
  {
    ruleId: "rule-deny",
    action: "shell",
    effect: "deny",
    matched: true,
    source: "builtin",
    index: 0,
    resource: "shell",
    reason: "blocked",
    inputs: { command: "rm -rf" },
    observed: { tool: "shell" },
  },
  {
    ruleId: "rule-allow",
    action: "read",
    effect: "allow",
    matched: true,
    source: "builtin",
    index: 1,
    resource: "fs_read",
    reason: "allowed",
  },
  {
    ruleId: "synthetic-fallback",
    action: "unknown",
    effect: "deny",
    matched: false,
    source: "synthetic",
  },
];

function trace(level: "notes" | "fails" | "full") {
  return buildGuardTrace({
    level,
    inputs: { b: 2, a: 1 },
    masking: { applied: true, redactions: 2 },
    decisiveRuleId: "rule-deny",
    ruleIds: ["rule-deny", "rule-allow", "rule-deny"],
    allSteps: STEPS,
  });
}

describe("selectTraceSteps", () => {
  it("keeps compact fields only at the notes level", () => {
    const steps = selectTraceSteps(STEPS, "notes");
    expect(steps).toHaveLength(3);
    expect(Object.keys(steps[0]!).sort()).toEqual(
      ["action", "effect", "matched", "ruleId", "source"].sort(),
    );
  });

  it("keeps failing and synthetic steps at the fails level", () => {
    const ids = selectTraceSteps(STEPS, "fails").map((step) => step.ruleId);
    expect(ids).toEqual(["rule-deny", "synthetic-fallback"]);
  });

  it("keeps rule detail at the full level", () => {
    const steps = selectTraceSteps(STEPS, "full");
    expect(steps[0]).toMatchObject({
      ruleId: "rule-deny",
      index: 0,
      resource: "shell",
      reason: "blocked",
      inputs: { command: "rm -rf" },
      observed: { tool: "shell" },
    });
  });
});

describe("buildGuardTrace", () => {
  it("builds a deterministic trace with sorted unique rule ids and a digest", () => {
    const first = trace("full");
    const second = trace("full");
    expect(first.schemaVersion).toBe(GUARD_EXPLAIN_SCHEMA);
    expect(first.level).toBe("full");
    expect(first.decisiveRuleId).toBe("rule-deny");
    expect(first.ruleIds).toEqual(["rule-allow", "rule-deny"]);
    expect(first.inputsDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.traceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.traceId.startsWith("sha256:")).toBe(true);
    expect(second.traceHash).toBe(first.traceHash);
    expect(second.traceId).toBe(first.traceId);
    expect(first.masking).toEqual({ applied: true, redactions: 2 });
  });

  it("gives different hashes for different levels", () => {
    expect(trace("notes").traceHash).not.toBe(trace("full").traceHash);
  });
});

describe("verifyGuardTrace", () => {
  it("verifies a trace it built", () => {
    expect(verifyGuardTrace(trace("full"))).toEqual({ valid: true });
    expect(verifyGuardTrace(trace("fails"))).toEqual({ valid: true });
  });

  it("rejects tampered inputs, hashes, ids and schemas", () => {
    const base = trace("full");

    const badInputs = { ...base, inputs: { a: 9, b: 2 } };
    expect(verifyGuardTrace(badInputs)).toEqual({
      valid: false,
      reason: "inputs_digest_mismatch",
    });

    const badHash = { ...base, decisiveRuleId: "rule-allow" };
    expect(verifyGuardTrace(badHash).reason).toBe("trace_hash_mismatch");

    const badId = { ...base, traceId: `sha256:${"0".repeat(64)}` };
    expect(verifyGuardTrace(badId).reason).toBe("trace_id_mismatch");

    const badSchema = { ...base, schemaVersion: "dirgha.guard.explain.v0" as never };
    expect(verifyGuardTrace(badSchema).valid).toBe(false);
    expect(verifyGuardTrace(badSchema).reason).toContain("unsupported_trace_schema");

    expect(verifyGuardTrace(null as never)).toEqual({ valid: false, reason: "invalid_trace" });
    expect(verifyGuardTrace({ schemaVersion: GUARD_EXPLAIN_SCHEMA } as never)).toEqual({
      valid: false,
      reason: "malformed_trace",
    });
  });
});

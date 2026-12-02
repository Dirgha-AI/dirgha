/**
 * The standard decision vocabulary and its bridge from engine verdicts
 * (`32-verdict-vocabulary.md`). These pin the two things a surface depends on:
 * every verdict maps to exactly one of the four standard decisions, and the
 * display states (`CLAMPED`, `COND`, `ESCALATE`) are a decision plus an
 * obligation or advice - never a fifth decision value.
 */
import { describe, expect, it } from "vitest";
import { toDecision, verdictToDecision, type Decision } from "../decision.js";

const FOUR: Decision[] = ["allow", "deny", "indeterminate", "not_applicable"];

describe("verdictToDecision", () => {
  it("maps every known engine verdict to one of the four standard decisions", () => {
    const cases: Array<[string, Decision]> = [
      ["ALLOW", "allow"],
      ["APPROVED", "allow"],
      ["CLAMPED", "allow"], // a permission with a bound
      ["REFUSE", "deny"],
      ["DENY", "deny"],
      ["FORBIDDEN", "deny"],
      ["ESCALATE", "deny"], // fail-closed: nothing has run yet
      ["INDETERMINATE", "indeterminate"],
      ["UNMEASURABLE", "indeterminate"],
      ["INFO", "not_applicable"],
      ["NOT_APPLICABLE", "not_applicable"],
    ];
    for (const [verdict, decision] of cases) {
      expect(verdictToDecision(verdict), verdict).toBe(decision);
      expect(FOUR).toContain(verdictToDecision(verdict));
    }
  });

  it("is case- and whitespace-insensitive", () => {
    expect(verdictToDecision("  allow ")).toBe("allow");
    expect(verdictToDecision("Refuse")).toBe("deny");
  });

  it("fails closed to deny for an unrecognised verdict", () => {
    expect(verdictToDecision("WOBBLE")).toBe("deny");
    expect(verdictToDecision("")).toBe("deny");
  });
});

describe("toDecision", () => {
  it("carries ESCALATE as deny plus a requires_approval advice", () => {
    const result = toDecision("ESCALATE");
    expect(result.decision).toBe("deny");
    expect(result.display).toBe("ESCALATE");
    expect(result.advice).toEqual([{ type: "requires_approval", approver: "unassigned" }]);
    expect(result.obligations).toEqual([]);
  });

  it("names the approver and deadline when given", () => {
    const result = toDecision("ESCALATE", { approver: "human:salik", deadline: "2026-12-10T00:00:00Z" });
    expect(result.advice[0]).toEqual({
      type: "requires_approval",
      approver: "human:salik",
      deadline: "2026-12-10T00:00:00Z",
    });
  });

  it("carries CLAMPED as allow plus a bounded obligation", () => {
    const result = toDecision("CLAMPED", { bound: { limit: 5, unit: "rows", consumed: 0, remainder: 5 } });
    expect(result.decision).toBe("allow");
    expect(result.display).toBe("CLAMPED");
    expect(result.obligations).toEqual([
      { type: "bounded", limit: 5, unit: "rows", consumed: 0, remainder: 5 },
    ]);
  });

  it("shows COND for a conditional decision without changing the decision", () => {
    const allow = toDecision("ALLOW", {
      condition: { predicate: "resource.owner == subject", reads: ["resource.owner"] },
    });
    expect(allow.decision).toBe("allow");
    expect(allow.display).toBe("COND");
    expect(allow.obligations[0]).toEqual({
      type: "condition",
      predicate: "resource.owner == subject",
      reads: ["resource.owner"],
    });

    const deny = toDecision("REFUSE", { condition: { predicate: "ip in allowlist" } });
    expect(deny.decision).toBe("deny");
    expect(deny.display).toBe("COND");
  });

  it("a plain decision has no obligations or advice and its own display label", () => {
    expect(toDecision("ALLOW")).toMatchObject({ decision: "allow", display: "ALLOW", obligations: [], advice: [] });
    expect(toDecision("REFUSE")).toMatchObject({ decision: "deny", display: "DENY", obligations: [], advice: [] });
    expect(toDecision("INDETERMINATE")).toMatchObject({ decision: "indeterminate", display: "INDETERMINATE" });
    expect(toDecision("INFO")).toMatchObject({ decision: "not_applicable", display: "NOT APPLICABLE" });
  });

  it("keeps the source verdict unchanged", () => {
    expect(toDecision("REFUSE").source).toBe("REFUSE");
    expect(toDecision("CLAMPED").source).toBe("CLAMPED");
  });
});

/**
 * Canonical decision conformance vectors from dirgha-stack.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  DECISIONS,
  composeDecisions,
  isDecision,
  mapDecision,
  type Decision,
} from "../decisions.js";

interface MappingVector {
  id: string;
  input: unknown;
  expected: Decision;
}

interface CompositionVector {
  id: string;
  input: Decision[];
  expectedComposition: Decision;
}

const mappingVectors: MappingVector[] = [
  { id: "allow-from-lokahi-compliant", input: { value: "compliant" }, expected: "ALLOW" },
  { id: "deny-from-lokahi-forbidden", input: { value: "forbidden" }, expected: "DENY" },
  { id: "escalate-from-lokahi", input: { value: "escalate" }, expected: "ESCALATE" },
  { id: "indeterminate-from-timeout", input: { value: "timeout" }, expected: "INDETERMINATE" },
  { id: "indeterminate-from-malformed-output", input: { value: "MAYBE" }, expected: "INDETERMINATE" },
  { id: "indeterminate-from-missing-input", input: null, expected: "INDETERMINATE" },
  {
    id: "clamped-without-rewrite-escalates",
    input: { value: "CLAMPED", rewritten: false, reEvaluated: false },
    expected: "ESCALATE",
  },
  {
    id: "clamped-after-rewrite-allows",
    input: { value: "CLAMPED", rewritten: true, reEvaluated: true },
    expected: "ALLOW",
  },
];

const compositionVectors: CompositionVector[] = [
  { id: "compose-allow-and-escalate", input: ["ALLOW", "ESCALATE"], expectedComposition: "ESCALATE" },
  {
    id: "compose-escalate-and-indeterminate",
    input: ["ESCALATE", "INDETERMINATE"],
    expectedComposition: "INDETERMINATE",
  },
  { id: "compose-deny-and-allow", input: ["DENY", "ALLOW"], expectedComposition: "DENY" },
  { id: "compose-empty-is-indeterminate", input: [], expectedComposition: "INDETERMINATE" },
];

describe("canonical module decisions", () => {
  it.each(mappingVectors)("$id", ({ input, expected }) => {
    expect(mapDecision(input)).toBe(expected);
  });

  it.each(compositionVectors)("$id", ({ input, expectedComposition }) => {
    expect(composeDecisions(input)).toBe(expectedComposition);
  });

  it("passes all four canonical decisions through unchanged", () => {
    expect(DECISIONS).toEqual(["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"]);
    for (const decision of DECISIONS) {
      expect(isDecision(decision)).toBe(true);
      expect(mapDecision({ value: decision })).toBe(decision);
    }
  });

  it("rejects unknown composition values instead of averaging them", () => {
    expect(composeDecisions(["ALLOW", "MAYBE"])).toBe("INDETERMINATE");
  });

  it("keeps DENY above INDETERMINATE, ESCALATE, and ALLOW", () => {
    expect(composeDecisions(["ALLOW", "ESCALATE", "INDETERMINATE", "DENY"])).toBe("DENY");
  });
});

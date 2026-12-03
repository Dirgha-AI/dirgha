import { describe, expect, it } from "vitest";

import type { Item } from "../../generated/app-server";
import { verdictTone as traceVerdictTone } from "../controlplane/tracePresentation";
import {
  formatBound,
  isGatedStep,
  stepGovernance,
  verdictLabel,
  verdictSeverity,
  verdictTone,
  type VerdictTone,
} from "./verdict";

function step(payload: Item["payload"], kind: Item["kind"] = "command_execution"): Item {
  return {
    id: "item-1",
    threadId: "thread-1",
    turnId: "turn-1",
    ordinal: 1,
    kind,
    status: "completed",
    summary: "ran the tests",
    payload,
    createdAt: "2026-12-03T10:00:00Z",
    updatedAt: "2026-12-03T10:00:01Z",
  };
}

describe("verdictTone", () => {
  it("gives the four named verdicts one colour each", () => {
    expect(verdictTone("ALLOW")).toBe("allow");
    expect(verdictTone("CLAMPED")).toBe("clamped");
    expect(verdictTone("FORBIDDEN")).toBe("forbidden");
    expect(verdictTone("UNMEASURABLE")).toBe("unmeasurable");
  });

  it("accepts the standard decision vocabulary the SDK derives", () => {
    expect(verdictTone("allow")).toBe("allow");
    expect(verdictTone("deny")).toBe("forbidden");
    expect(verdictTone("indeterminate")).toBe("unmeasurable");
  });

  it("keeps a refusal's own word while sharing the refusal colour", () => {
    expect(verdictTone("REFUSE")).toBe("forbidden");
    expect(verdictTone("REFUSED")).toBe("forbidden");
    expect(verdictLabel("REFUSE")).toBe("REFUSE");
    expect(verdictTone("not_applicable")).toBeNull();
  });

  it("paints an escalation as a refusal and keeps its own word", () => {
    // ESCALATE is a recorded decision: the gate declined to run the action and
    // asked for a human. Visible and red, never "not recorded".
    expect(verdictTone("ESCALATE")).toBe("forbidden");
    expect(verdictTone(" escalate ")).toBe("forbidden");
    expect(verdictLabel("ESCALATE")).toBe("ESCALATE");
  });

  it("reads the shared verdict words through the trace drawer's mapping", () => {
    // One reading of a verdict word, two palettes: if the drawer changes what a
    // word means, this pane follows instead of forking the vocabulary (T-75).
    const bridge: Record<string, VerdictTone | null> = {
      allow: "allow",
      refuse: "forbidden",
      escalate: "forbidden",
      neutral: null,
    };
    for (const word of ["ALLOW", "APPROVED", "REFUSE", "ESCALATE", "INFO"]) {
      expect(verdictTone(word)).toBe(bridge[traceVerdictTone(word)]);
    }
    // The words only this pane knows still land on a tone.
    expect(traceVerdictTone("CLAMPED")).toBe("neutral");
    expect(verdictTone("CLAMPED")).toBe("clamped");
    // Every spelling the pane accepted before the bridge still lands on a tone:
    // an alias that quietly falls back to "not recorded" is fail-open.
    expect(
      [
        "ALLOW",
        "APPROVED",
        "CLAMPED",
        "BOUNDED",
        "FORBIDDEN",
        "REFUSE",
        "REFUSED",
        "DENY",
        "DENIED",
        "BLOCKED",
        "BLOCK",
        "UNMEASURABLE",
        "UNMEASURED",
        "INDETERMINATE",
        "UNKNOWN",
      ].map(verdictTone),
    ).not.toContain(null);
  });

  it("orders the tones by restrictiveness", () => {
    expect(verdictSeverity("forbidden")).toBeGreaterThan(verdictSeverity("unmeasurable"));
    expect(verdictSeverity("unmeasurable")).toBeGreaterThan(verdictSeverity("clamped"));
    expect(verdictSeverity("clamped")).toBeGreaterThan(verdictSeverity("allow"));
    expect(verdictSeverity(null)).toBeLessThan(verdictSeverity("allow"));
  });
});

describe("stepGovernance", () => {
  it("reads a gate decision from the payload root", () => {
    const governance = stepGovernance(
      step({
        verdict: "CLAMPED",
        reason: "read-only window",
        bound: { limit: 5, unit: "rows", consumed: 2, remainder: 3 },
        approvalStatus: "pending",
      }),
    );
    expect(governance?.verdict).toEqual({
      label: "CLAMPED",
      tone: "clamped",
      source: "CLAMPED",
      reason: "read-only window",
      bound: { limit: 5, unit: "rows", consumed: 2, remainder: 3 },
      approval: "pending",
    });
  });

  it("reads a decision nested under a gate record", () => {
    const governance = stepGovernance(
      step({ gate: { verdict: "FORBIDDEN", reason: "outside the workspace" } }),
    );
    expect(governance?.verdict?.tone).toBe("forbidden");
    expect(governance?.verdict?.reason).toBe("outside the workspace");
  });

  it("does not turn a missing verdict into an allow", () => {
    const governance = stepGovernance(step({ activity: { kind: "run", label: "Run" } }));
    expect(governance).not.toBeNull();
    expect(governance?.verdict).toBeNull();
    expect(governance?.receipt.state).toBe("missing");
  });

  it("does not invent a verdict for a word outside the decision set", () => {
    expect(stepGovernance(step({ verdict: "not_applicable" }))?.verdict).toBeNull();
  });

  it("records an ESCALATE as a refusal instead of reporting silence", () => {
    const governance = stepGovernance(
      step({
        verdict: "ESCALATE",
        reason: "unknown MCP tool",
        approvalStatus: "pending",
      }),
    );
    expect(governance?.verdict).toEqual({
      label: "ESCALATE",
      tone: "forbidden",
      source: "ESCALATE",
      reason: "unknown MCP tool",
      bound: null,
      approval: "pending",
    });
  });

  it("reads a signed receipt with its reference and signer", () => {
    const governance = stepGovernance(
      step({
        verdict: "ALLOW",
        receipt: {
          hash: "ab".repeat(32),
          signature: "c2ln",
          signerFingerprint: "SHA256:abc",
          algorithm: "Ed25519",
        },
      }),
    );
    expect(governance?.receipt).toEqual({
      state: "signed",
      ref: "ab".repeat(32),
      signer: "SHA256:abc",
      method: "Ed25519",
    });
  });

  it("calls a receipt without a signature unsigned, not signed", () => {
    const governance = stepGovernance(
      step({ verdict: "ALLOW", receipt: { digest: "sha256:feed" } }),
    );
    expect(governance?.receipt.state).toBe("unsigned");
    expect(governance?.receipt.ref).toBe("sha256:feed");
  });

  it("reads a receipt recorded beside the decision in the gate record", () => {
    const governance = stepGovernance(
      step({ gate: { verdict: "ALLOW", receipt: { receiptId: "rcpt-1" } } }),
    );
    expect(governance?.receipt).toEqual({
      state: "unsigned",
      ref: "rcpt-1",
      signer: null,
      method: null,
    });
  });

  it("stands in front of tool steps only", () => {
    expect(isGatedStep(step({}, "command_execution"))).toBe(true);
    expect(isGatedStep(step({}, "tool_call"))).toBe(true);
    expect(isGatedStep(step({}, "file_change"))).toBe(true);
    expect(isGatedStep(step({}, "diff"))).toBe(true);
    expect(isGatedStep(step({}, "test_result"))).toBe(false);
    expect(isGatedStep(step({}, "reasoning_summary"))).toBe(false);
    expect(isGatedStep(step({}, "assistant_message"))).toBe(false);
    expect(stepGovernance(step({ verdict: "ALLOW" }, "plan"))).toBeNull();
  });
});

describe("formatBound", () => {
  it("states the limit, what was used and what is left", () => {
    expect(
      formatBound({ limit: 5, unit: "rows", consumed: 2, remainder: 3 }),
    ).toBe("limit 5 rows · 2 used · 3 left");
  });

  it("says nothing when there is no bound to state", () => {
    expect(formatBound({})).toBeNull();
  });
});

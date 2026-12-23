import { describe, expect, it } from "vitest";

import type { Item } from "../../generated/app-server";
import { verdictTone as traceVerdictTone } from "../controlplane/tracePresentation";
import {
  formatBound,
  isGatedStep,
  readKernelGate,
  isRefusalVerdict,
  stepGovernance,
  turnGovernance,
  verdictLabel,
  verdictSeverity,
  verdictTone,
  type StepVerdict,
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

  it("calls a receipt without a signature recorded, not signed", () => {
    const governance = stepGovernance(
      step({ verdict: "ALLOW", receipt: { digest: "sha256:feed" } }),
    );
    expect(governance?.receipt.state).toBe("recorded");
    expect(governance?.receipt.ref).toBe("sha256:feed");
  });

  it("calls a receipt verified only when a signature and a recorded check agree", () => {
    const verified = stepGovernance(
      step({
        verdict: "ALLOW",
        receipt: {
          hash: "ab".repeat(32),
          signature: "c2ln",
          verification: { valid: true },
        },
      }),
    );
    expect(verified?.receipt.state).toBe("verified");

    const flagOnly = stepGovernance(
      step({
        verdict: "ALLOW",
        gate: {
          verdict: "ALLOW",
          receipt: { hash: "ab".repeat(32), signature: "c2ln" },
          verificationValid: true,
        },
      }),
    );
    expect(flagOnly?.receipt.state).toBe("verified");

    // A signature nobody recorded checking is signed, never verified.
    const signedOnly = stepGovernance(
      step({
        verdict: "ALLOW",
        receipt: { hash: "ab".repeat(32), signature: "c2ln" },
      }),
    );
    expect(signedOnly?.receipt.state).toBe("signed");

    // A verification claim on an unsigned reference proves nothing.
    const unsignedClaim = stepGovernance(
      step({
        verdict: "ALLOW",
        receipt: { hash: "ab".repeat(32), verified: true },
      }),
    );
    expect(unsignedClaim?.receipt.state).toBe("recorded");
  });

  it("reads a receipt recorded beside the decision in the gate record", () => {
    const governance = stepGovernance(
      step({ gate: { verdict: "ALLOW", receipt: { receiptId: "rcpt-1" } } }),
    );
    expect(governance?.receipt).toEqual({
      state: "recorded",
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

describe("isRefusalVerdict", () => {
  const verdict = (partial: Partial<StepVerdict>): StepVerdict => ({
    label: "ALLOW",
    tone: "allow",
    source: "ALLOW",
    reason: null,
    bound: null,
    approval: null,
    ...partial,
  });

  it("names the refusal words, in every spelling the gate uses", () => {
    for (const label of ["FORBIDDEN", "REFUSE", "REFUSED", "DENY", "DENIED", "BLOCK", "BLOCKED"]) {
      expect(
        isRefusalVerdict(verdict({ label, tone: "forbidden" })),
      ).toBe(true);
    }
  });

  it("does not call an escalation a refusal while it waits for a human", () => {
    expect(
      isRefusalVerdict(
        verdict({ label: "ESCALATE", tone: "forbidden", approval: "pending" }),
      ),
    ).toBe(false);
    expect(
      isRefusalVerdict(
        verdict({ label: "ESCALATE", tone: "forbidden", approval: "required" }),
      ),
    ).toBe(false);
  });

  it("calls an escalation a refusal once the human refused it", () => {
    expect(
      isRefusalVerdict(
        verdict({ label: "ESCALATE", tone: "forbidden", approval: "refused" }),
      ),
    ).toBe(true);
  });

  it("leaves allows and bounded permissions alone", () => {
    expect(isRefusalVerdict(verdict({}))).toBe(false);
    expect(
      isRefusalVerdict(verdict({ label: "CLAMPED", tone: "clamped" })),
    ).toBe(false);
    expect(
      isRefusalVerdict(verdict({ label: "UNMEASURABLE", tone: "unmeasurable" })),
    ).toBe(false);
  });
});

describe("turnGovernance", () => {
  it("keeps the most restrictive verdict of the Turn's gated steps", () => {
    const items = [
      step({ verdict: "ALLOW" }),
      { ...step({ verdict: "CLAMPED" }), id: "item-2" },
      { ...step({ verdict: "FORBIDDEN", reason: "outside" }), id: "item-3" },
    ];
    const governance = turnGovernance(items, "turn-1");
    expect(governance.verdict?.label).toBe("FORBIDDEN");
    expect(governance.verdict?.tone).toBe("forbidden");
  });

  it("keeps the strongest receipt any step of the Turn left", () => {
    const items = [
      step({ verdict: "ALLOW", receipt: { digest: "sha256:feed" } }),
      {
        ...step({
          verdict: "CLAMPED",
          receipt: { hash: "ab".repeat(32), signature: "c2ln" },
        }),
        id: "item-2",
      },
    ];
    const governance = turnGovernance(items, "turn-1");
    expect(governance.verdict?.label).toBe("CLAMPED");
    expect(governance.receipt.state).toBe("signed");
    expect(governance.receipt.ref).toBe("ab".repeat(32));
  });

  it("does not borrow a verdict from another Turn or an ungated step", () => {
    const items = [
      { ...step({ verdict: "FORBIDDEN" }), turnId: "turn-2" },
      { ...step({ verdict: "ALLOW" }, "plan"), id: "item-2" },
    ];
    const governance = turnGovernance(items, "turn-1");
    expect(governance.verdict).toBeNull();
    expect(governance.receipt.state).toBe("missing");
  });

  it("records no verdict for gated steps that recorded none", () => {
    const governance = turnGovernance(
      [step({ activity: { kind: "run", label: "Run" } })],
      "turn-1",
    );
    expect(governance.verdict).toBeNull();
    expect(governance.receipt.state).toBe("missing");
  });
});

describe("readKernelGate", () => {
  it("reads allow, deny and escalate verdicts with reasons", () => {
    expect(
      readKernelGate({ verdict: { Allow: { rule_checked: "read_only" } }, allowed: true }),
    ).toEqual({ decision: "allow", reason: "read_only", ruleId: "read_only" });
    expect(
      readKernelGate({
        verdict: { Deny: { rule_id: "L2", reason: "write blocked" } },
        allowed: false,
      }),
    ).toEqual({ decision: "deny", reason: "write blocked", ruleId: "L2" });
    expect(
      readKernelGate({ verdict: { DenyTimeout: { waited_ms: 5000 } }, allowed: false }),
    ).toMatchObject({ decision: "escalate" });
    expect(
      readKernelGate({ verdict: { DissentFreeze: { dissenting_verifiers: 2 } } }),
    ).toMatchObject({ decision: "escalate", reason: "2 verifier(s) dissented" });
  });

  it("reads the kernel_unavailable error honestly and ignores non-verdicts", () => {
    expect(
      readKernelGate({
        error: { code: "kernel_unavailable", message: "host not available" },
      }),
    ).toEqual({ decision: "kernel_unavailable", reason: "host not available", ruleId: null });
    expect(readKernelGate({ code: "kernel_unavailable", message: "missing" })).toMatchObject({
      decision: "kernel_unavailable",
    });
    expect(readKernelGate({ verdict: "ALLOW" })).toBeNull();
    expect(readKernelGate(null)).toBeNull();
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

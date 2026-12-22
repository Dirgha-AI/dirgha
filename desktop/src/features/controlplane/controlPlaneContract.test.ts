import { describe, expect, it } from "vitest";

import { asApproval } from "./controlPlaneContract";

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "bash",
    action: "shell.run",
    target: "git push origin main",
    input: { command: "git push origin main" },
    hostDigest: "ab".repeat(32),
    ruleId: "s2-push",
    ttlSeconds: 45,
    requestedAt: "2026-11-30T07:00:00.000Z",
    expiresAt: "2026-11-30T07:00:45.000Z",
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 45,
    ...overrides,
  };
}

describe("asApproval canonical mapping", () => {
  it("maps every canonical field exactly as returned", () => {
    const parsed = asApproval(
      base({
        kind: "spend",
        riskLevel: "critical",
        canonicalStatus: "denied",
        requester: { id: "agent_1", kind: "agent", label: "Planner" },
        resource: { summary: "Spend $20", diffRef: "diff:1", contextRef: "ctx:2" },
        stepUp: { required: true, methods: ["webauthn"] },
        auditRef: "aud_1",
        receiptRef: "rcp_1",
        quorum: { m: 2, n: 3, met: 1, approvers: ["usr_a"], satisfied: false },
        votes: [
          {
            approverId: "usr_a",
            decision: "approve",
            note: "ok",
            votedAt: "2026-11-30T07:00:05.000Z",
            approverKeyFingerprint: "fp",
            ticketVersion: "lokahi.s2.v1",
            stepUpVerified: true,
          },
        ],
      }),
    );
    expect(parsed?.kind).toBe("spend");
    expect(parsed?.riskLevel).toBe("critical");
    expect(parsed?.canonicalStatus).toBe("denied");
    expect(parsed?.requester).toEqual({ id: "agent_1", kind: "agent", label: "Planner" });
    expect(parsed?.resource).toEqual({ summary: "Spend $20", diffRef: "diff:1", contextRef: "ctx:2" });
    expect(parsed?.stepUp).toEqual({ required: true, methods: ["webauthn"] });
    expect(parsed?.auditRef).toBe("aud_1");
    expect(parsed?.receiptRef).toBe("rcp_1");
    expect(parsed?.quorum).toEqual({ m: 2, n: 3, met: 1, approvers: ["usr_a"], satisfied: false });
    expect(parsed?.votes?.[0]).toMatchObject({ approverId: "usr_a", decision: "approve", stepUpVerified: true });
  });

  it("leaves canonical fields absent on a legacy response", () => {
    const parsed = asApproval(base());
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBeUndefined();
    expect(parsed?.riskLevel).toBeUndefined();
    expect(parsed?.canonicalStatus).toBeUndefined();
    expect(parsed?.requester).toBeUndefined();
    expect(parsed?.resource).toBeUndefined();
    expect(parsed?.stepUp).toBeUndefined();
    expect(parsed?.quorum).toBeUndefined();
    expect(parsed?.votes).toBeUndefined();
  });

  it("refuses malformed canonical shapes rather than rendering them half-known", () => {
    expect(asApproval(base({ canonicalStatus: "archived" }))).toBeNull();
    expect(asApproval(base({ riskLevel: "extreme" }))).toBeNull();
    expect(asApproval(base({ resource: "not-an-object" }))).toBeNull();
    expect(asApproval(base({ resource: { summary: 42 } }))).toBeNull();
    expect(asApproval(base({ stepUp: { required: true, methods: "webauthn" } }))).toBeNull();
    expect(asApproval(base({ quorum: { m: 0, n: 3, met: 0, approvers: [], satisfied: false } }))).toBeNull();
    expect(asApproval(base({ quorum: { m: 3, n: 2, met: 0, approvers: [], satisfied: false } }))).toBeNull();
    expect(asApproval(base({ votes: "nope" }))).toBeNull();
    expect(asApproval(base({ votes: [{ approverId: "u", decision: "maybe", votedAt: "x" }] }))).toBeNull();
  });
});

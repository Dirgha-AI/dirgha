import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type { ApprovalRecord } from "./controlPlaneContract";
import { ApprovalDrawer } from "./ApprovalDrawer";

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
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

const props = {
  deciding: null,
  notice: null,
  offsetMs: 0,
  onDecide: () => undefined,
};

describe("ApprovalDrawer", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(cleanup);

  it("counts the window down and offers a decision", () => {
    const now = Date.parse("2026-11-30T07:00:31.000Z");
    render(<ApprovalDrawer approval={approval()} nowMs={now} {...props} />);
    expect(screen.getByText("14s")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve once/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Refuse/ })).toBeTruthy();
  });

  it("states an expired window instead of offering a button that can only 410", () => {
    const now = Date.parse("2026-11-30T07:00:50.000Z");
    render(<ApprovalDrawer approval={approval()} nowMs={now} {...props} />);
    expect(screen.getByText(/410/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve once/ })).toBeNull();
  });

  it("bounds a very long argument list behind an expand control", () => {
    const longInput = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`key_${index}`, `value_${index}`]),
    );
    render(
      <ApprovalDrawer approval={approval({ input: longInput })} nowMs={Date.parse("2026-11-30T07:00:10.000Z")} {...props} />,
    );
    expect(screen.getByRole("button", { name: /Show all \d+ lines/ })).toBeTruthy();
  });

  it("shows the host digest and the approval id", () => {
    render(<ApprovalDrawer approval={approval()} nowMs={Date.parse("2026-11-30T07:00:10.000Z")} {...props} />);
    expect(screen.getByText("apr_1")).toBeTruthy();
    expect(screen.getByText(/abababab/)).toBeTruthy();
  });

  it("reports a signed approval with who signed it", () => {
    render(
      <ApprovalDrawer
        approval={approval({
          status: "approved",
          decidedAt: "2026-11-30T07:00:20.000Z",
          decidedBy: "usr_9",
          decisionSignature: "ed25519:abc",
        })}
        nowMs={Date.parse("2026-11-30T07:00:31.000Z")}
        {...props}
      />,
    );
    expect(screen.getByText(/usr_9/)).toBeTruthy();
    expect(screen.getByText("ed25519:abc")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve once/ })).toBeNull();
  });
});

describe("ApprovalDrawer canonical fields", () => {
  beforeAll(() => {
    initI18n();
    __setLocaleForTests("en");
  });
  afterEach(cleanup);

  const now = Date.parse("2026-11-30T07:00:10.000Z");

  it("renders every canonical field the control plane returned", () => {
    render(
      <ApprovalDrawer
        approval={approval({
          kind: "spend",
          riskLevel: "high",
          canonicalStatus: "pending",
          requester: { id: "agent_1", kind: "agent", label: "Planner" },
          resource: {
            summary: "Spend $20 on the card",
            diffRef: "git:diff/abc123def4567890",
            contextRef: "mem://context/9876543210",
          },
          stepUp: { required: true, methods: ["webauthn", "totp"] },
          auditRef: "aud_1234567890abcdef",
          receiptRef: "rcp_0987654321fedcba",
          quorum: { m: 2, n: 3, met: 1, approvers: ["usr_a"], satisfied: false },
          votes: [
            {
              approverId: "usr_a",
              decision: "approve",
              note: "looks right",
              votedAt: "2026-11-30T07:00:05.000Z",
              approverKeyFingerprint: "fp",
              ticketVersion: "lokahi.s2.v1",
              stepUpVerified: true,
            },
          ],
        })}
        nowMs={now}
        {...props}
      />,
    );
    expect(screen.getByText("spend")).toBeTruthy();
    expect(screen.getByText("high")).toBeTruthy();
    expect(screen.getByText("pending")).toBeTruthy();
    expect(screen.getByText(/Planner/)).toBeTruthy();
    expect(screen.getByText("Spend $20 on the card")).toBeTruthy();
    expect(screen.getByText(/webauthn, totp/)).toBeTruthy();
    expect(screen.getByText(/1 of 2 approvals \(set of 3\)/)).toBeTruthy();
    expect(screen.getAllByText("usr_a").length).toBeGreaterThan(0);
    expect(screen.getByText("looks right")).toBeTruthy();
    expect(screen.getByText("lokahi.s2.v1")).toBeTruthy();
    // Refs are truncated in the button label but carried in the title.
    expect(screen.getByRole("button", { name: "Copy diff reference" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy context reference" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy audit reference" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy receipt reference" })).toBeTruthy();
  });

  it("renders a legacy record without inventing canonical values", () => {
    render(<ApprovalDrawer approval={approval()} nowMs={now} {...props} />);
    expect(screen.queryByText("Canonical record")).toBeNull();
    expect(screen.queryByText("not recorded")).toBeNull();
    expect(screen.queryByText("high")).toBeNull();
    expect(screen.queryByText("Quorum votes")).toBeNull();
  });

  it("states an absent reference as not recorded when other canonical fields exist", () => {
    render(
      <ApprovalDrawer
        approval={approval({
          kind: "release",
          riskLevel: "low",
          canonicalStatus: "pending",
          resource: { summary: "Cut 1.4.0", diffRef: null, contextRef: null },
          auditRef: null,
          receiptRef: null,
        })}
        nowMs={now}
        {...props}
      />,
    );
    expect(screen.getByText("Canonical record")).toBeTruthy();
    expect(screen.getAllByText("not recorded").length).toBeGreaterThan(0);
    expect(screen.queryByText(/1 of/)).toBeNull();
  });
});

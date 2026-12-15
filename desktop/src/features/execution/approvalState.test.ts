import { describe, expect, it } from "vitest";

import type { ApprovalDecision, ApprovalStatus } from "../../generated/app-server";
import { approvalState, canRespond } from "./approvalState";

const STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved_once",
  "approved_session",
  "denied",
  "cancelled",
  "expired",
];
const DECISIONS: readonly ApprovalDecision[] = ["approved_once", "approved_session", "denied"];

const STATE_CASES = [
  { status: "pending", tone: "pending", allowedActions: DECISIONS },
  { status: "approved_once", tone: "approved", allowedActions: [] },
  { status: "approved_session", tone: "approved", allowedActions: [] },
  { status: "denied", tone: "denied", allowedActions: [] },
  { status: "cancelled", tone: "cancelled", allowedActions: [] },
  { status: "expired", tone: "expired", allowedActions: [] },
  { status: "unknown", tone: "unknown", allowedActions: [] },
  { status: "", tone: "unknown", allowedActions: [] },
  { status: null, tone: "unknown", allowedActions: [] },
  { status: undefined, tone: "unknown", allowedActions: [] },
] as const;

describe("approvalState", () => {
  it.each(STATE_CASES)("maps $status to $tone with allowed actions $allowedActions", (expected) => {
    expect(approvalState(expected.status)).toEqual({
      status: expected.tone === "unknown" ? "unknown" : expected.status,
      tone: expected.tone,
      allowedActions: expected.allowedActions,
    });
  });

  it.each(STATUSES)("allows only decisions on pending, not %s", (status) => {
    for (const decision of DECISIONS) {
      expect(canRespond(status, decision)).toBe(status === "pending");
    }
  });

  it.each([undefined, null, "", "unexpected", "PENDING"])(
    "fails closed for unknown or missing status %s",
    (status) => {
      expect(approvalState(status).allowedActions).toEqual([]);
      for (const decision of DECISIONS) expect(canRespond(status, decision)).toBe(false);
    },
  );

  it("rejects every decision for every terminal state", () => {
    const transitions = STATUSES.filter((status) => status !== "pending").flatMap((status) =>
      DECISIONS.map((decision) => ({ status, decision })),
    );
    expect(transitions).toHaveLength(15);
    for (const { status, decision } of transitions) {
      expect(canRespond(status, decision)).toBe(false);
    }
  });
});

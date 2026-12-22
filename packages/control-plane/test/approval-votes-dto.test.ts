/**
 * The approval DTO carries the persisted quorum votes additively: approver,
 * decision, note, time, and the ticket/step-up facts verified at vote time.
 * The aggregate `quorum` and the per-vote `votes` are derived from the same
 * rows, so a reader never sees a count without the votes behind it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toApprovalDto } from "../src/approvals/service.ts";
import type { ApprovalRow, ApprovalVoteRow } from "../src/types.ts";

function row(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "pay",
    action: "charge",
    target: "card",
    inputJson: JSON.stringify({ amountCents: 2000 }),
    hostDigest: "ab".repeat(32),
    ruleId: null,
    ttlSeconds: 45,
    requestedAt: "2026-11-30T07:00:00.000Z",
    expiresAt: "2026-11-30T07:00:45.000Z",
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    decisionTicketJson: null,
    requestedBy: "usr_req",
    assigneeUserId: null,
    assigneeRole: null,
    notify: "none",
    notifyStatus: null,
    notifyReason: null,
    kind: "spend",
    riskLevel: "high",
    stepUpRequired: true,
    stepUpMethods: ["webauthn"],
    quorumM: 2,
    quorumN: 3,
    ...overrides,
  };
}

function vote(overrides: Partial<ApprovalVoteRow> = {}): ApprovalVoteRow {
  return {
    id: "vote_1",
    workspaceId: "wsp_1",
    approvalId: "apr_1",
    approverId: "usr_a",
    decision: "approve",
    note: "ok",
    signature: "ed25519:sig",
    ticketJson: null,
    approverKeyFingerprint: "fp",
    ticketNonce: "nonce",
    ticketVersion: "lokahi.s2.v1",
    stepUpJson: JSON.stringify({ verified: true, method: "webauthn", proofDigest: "d" }),
    idempotencyKey: "k1",
    votedAt: "2026-11-30T07:00:05.000Z",
    ...overrides,
  };
}

describe("approval DTO votes", () => {
  it("serializes each persisted vote next to the aggregate quorum", () => {
    const dto = toApprovalDto(row(), new Date("2026-11-30T07:00:10.000Z"), [
      vote(),
      vote({ id: "vote_2", approverId: "usr_b", decision: "deny", note: null, stepUpJson: null }),
    ]);
    assert.deepEqual(dto.quorum, { m: 2, n: 3, met: 1, approvers: ["usr_a"], satisfied: false });
    assert.equal(dto.votes.length, 2);
    assert.deepEqual(dto.votes[0], {
      approverId: "usr_a",
      decision: "approve",
      note: "ok",
      votedAt: "2026-11-30T07:00:05.000Z",
      approverKeyFingerprint: "fp",
      ticketVersion: "lokahi.s2.v1",
      stepUpVerified: true,
    });
    assert.equal(dto.votes[1].decision, "deny");
    assert.equal(dto.votes[1].stepUpVerified, null);
  });

  it("reports an empty vote list on the single-approver path", () => {
    const dto = toApprovalDto(row({ quorumM: null, quorumN: null }), new Date());
    assert.equal(dto.quorum, null);
    assert.deepEqual(dto.votes, []);
  });
});

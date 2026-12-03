/**
 * Approval routing: assignment to a person or a role, email delivery through
 * the Resend path (recorded, never fatal), and the honest `expired_unowned`
 * state for an approval nobody was ever asked to decide.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer } from "./support.ts";
import { addTeammate, seedTeam } from "./team-helpers.ts";
import type { AuthSession } from "./auth-helpers.ts";

const ACTION_INPUT = { command: "npm run build", cwd: "/work/app" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

interface ApprovalShape {
  id: string;
  status: string;
  assigneeUserId: string | null;
  assigneeRole: string | null;
  notify: string;
  notifyStatus: string | null;
  notifyReason: string | null;
  secondsRemaining: number;
}

function approvalBody(workspaceId: string, extra: Record<string, unknown> = {}) {
  return {
    workspaceId,
    tool: "shell",
    action: "exec",
    target: "build-host-01",
    input: ACTION_INPUT,
    hostDigest: HOST_DIGEST,
    ...extra,
  };
}

test("approval routing", async (t) => {
  const server = await startTestServer();
  const team = await seedTeam(server, "Routing workspace");
  const approverA = await addTeammate(server, team, "approver", "approver-a");
  const approverB = await addTeammate(server, team, "approver", "approver-b");
  const admin = await addTeammate(server, team, "admin", "admin");

  t.after(async () => {
    await server.close();
  });

  const create = (session: AuthSession, extra: Record<string, unknown> = {}) =>
    api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      body: approvalBody(team.workspaceId, extra),
      cookie: session.cookie,
      csrf: session.csrfToken,
    });

  const decide = (session: AuthSession, approvalId: string, decision = "approve") =>
    api<{ approval: ApprovalShape }>(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      body: { decision },
      cookie: session.cookie,
      csrf: session.csrfToken,
    });

  await t.test("an unassigned approval still goes to any approver", async () => {
    const created = await create(approverA);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.approval.assigneeUserId, null);
    assert.equal(created.body.approval.notify, "none");
    const decided = await decide(approverB, created.body.approval.id);
    assert.equal(decided.status, 200);
    assert.equal(decided.body.approval.status, "approved");
  });

  await t.test("a person assignment keeps other approvers out", async () => {
    const created = await create(approverA, { assigneeUserId: approverB.user.id });
    assert.equal(created.status, 201);
    assert.equal(created.body.approval.assigneeUserId, approverB.user.id);

    const wrongPerson = await decide(approverA, created.body.approval.id);
    assert.equal(wrongPerson.status, 403);

    const rightPerson = await decide(approverB, created.body.approval.id, "refuse");
    assert.equal(rightPerson.status, 200);
    assert.equal(rightPerson.body.approval.status, "refused");
  });

  await t.test("an owner or admin can still decide a routed approval", async () => {
    const created = await create(approverA, { assigneeUserId: approverB.user.id });
    assert.equal(created.status, 201);
    const decided = await decide(admin, created.body.approval.id);
    assert.equal(decided.status, 200, "the request must never become undecidable");
  });

  await t.test("a role assignment is a floor for the decider", async () => {
    const created = await create(approverA, { assigneeRole: "admin" });
    assert.equal(created.status, 201);
    const tooLow = await decide(approverB, created.body.approval.id);
    assert.equal(tooLow.status, 403);
    const highEnough = await decide(admin, created.body.approval.id);
    assert.equal(highEnough.status, 200);
  });

  await t.test("rejects an assignee who is not a member and an unknown role", async () => {
    const notMember = await create(approverA, { assigneeUserId: "usr_not_a_member" });
    assert.equal(notMember.status, 400);
    const badRole = await create(approverA, { assigneeRole: "viewer" });
    assert.equal(badRole.status, 400);
  });

  await t.test("records a skipped email when Resend is not configured", async () => {
    const created = await create(approverA, { assigneeUserId: approverB.user.id, notify: "email" });
    assert.equal(created.status, 201);
    assert.equal(created.body.approval.notify, "email");
    assert.equal(created.body.approval.notifyStatus, "skipped");
    assert.equal(created.body.approval.notifyReason, "resend_not_configured");
    assert.equal(created.body.approval.status, "pending", "mail never decides the approval");
  });

  await t.test("records a failed delivery without failing the approval", async () => {
    const unreachable = await startTestServer({
      resend: {
        apiKey: "test-key-not-real",
        apiBase: "http://127.0.0.1:9",
        from: "Dirgha <hello@dirgha.ai>",
        notifyTo: null,
      },
    });
    try {
      const owner = await seedTeam(unreachable, "Mail workspace");
      const created = await api<{ approval: ApprovalShape }>(unreachable.baseUrl, "POST", "/api/v1/approvals", {
        body: approvalBody(owner.workspaceId, { notify: "email", assigneeRole: "approver" }),
        cookie: owner.owner.cookie,
        csrf: owner.owner.csrfToken,
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.approval.notifyStatus, "failed");
      assert.match(String(created.body.approval.notifyReason), /network_error|timeout|http_/);
      assert.equal(created.body.approval.status, "pending");
    } finally {
      await unreachable.close();
    }
  });

  await t.test("distinguishes expired_unowned from expired", async () => {
    const unowned = await create(approverA, { ttlSeconds: 1 });
    const owned = await create(approverA, { ttlSeconds: 1, assigneeUserId: approverB.user.id });
    assert.equal(unowned.status, 201);
    assert.equal(owned.status, 201);

    const past = new Date(Date.now() - 1000).toISOString();
    server.repo.db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(past, unowned.body.approval.id);
    server.repo.db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(past, owned.body.approval.id);

    const listed = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${team.workspaceId}`,
      { cookie: admin.cookie },
    );
    const byId = new Map(listed.body.approvals.map((row) => [row.id, row]));
    assert.equal(byId.get(unowned.body.approval.id)?.status, "expired_unowned");
    assert.equal(byId.get(owned.body.approval.id)?.status, "expired");

    const filtered = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${team.workspaceId}&status=expired_unowned`,
      { cookie: admin.cookie },
    );
    assert.deepEqual(
      filtered.body.approvals.map((row) => row.id),
      [unowned.body.approval.id],
      "the audit can ask who was never asked",
    );

    const late = await decide(approverB, unowned.body.approval.id);
    assert.equal(late.status, 410);
  });
});

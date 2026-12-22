/**
 * UN4 canonical approval slice over HTTP: canonical fields, idempotent
 * double-decide, deny-wins, expiry, step-up, cancellation, append-only audit
 * with redaction, and tamper detection.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

interface ApprovalShape {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  hostDigest: string;
  ttlSeconds: number;
  requestedAt: string;
  expiresAt: string;
  status: string;
  canonicalStatus: string;
  kind: string;
  riskLevel: string;
  requester: { id: string; kind: string; label?: string };
  resource: { summary: string; diffRef: string | null; contextRef: string | null };
  stepUp: { required: boolean; methods: string[] };
  decision: {
    outcome: string;
    decidedBy: string;
    decidedAt: string;
    reason: string | null;
    idempotencyKey: string;
    stepUp: { verified: boolean; method: string | null; proofDigest: string | null } | null;
  } | null;
  cancelled: { cancelledBy: string; cancelledAt: string; reason: string | null; idempotencyKey: string } | null;
  auditRef: string | null;
  receiptRef: string | null;
  decisionSignature: string | null;
  decidedAt: string | null;
  secondsRemaining: number;
}

interface Seeded {
  workspaceId: string;
  approver: AuthSession;
  approverToken: string;
  viewerToken: string;
  userId: string;
}

async function seedWorkspace(server: TestServer, ownerEmail: string): Promise<Seeded> {
  const now = new Date().toISOString();
  // A real browser session is needed for session step-up on high-risk approvals;
  // the API tokens keep exercising the token-authenticated paths.
  const approver = await registerUser(server, ownerEmail);
  const userId = approver.user.id;
  const workspace = await createWorkspace(server, approver, "UN4 Approval Workspace");
  const mint = (role: "approver" | "viewer"): string => {
    const token = `drg_${randomBytes(18).toString("base64url")}`;
    server.repo.createApiToken({
      id: `tok_${randomUUID()}`,
      workspaceId: workspace.id,
      name: `${role} token`,
      tokenPrefix: token.slice(0, 12),
      tokenHash: sha256Hex(token),
      role,
      createdBy: userId,
      createdAt: now,
    });
    return token;
  };
  return {
    workspaceId: workspace.id,
    approver,
    approverToken: mint("approver"),
    viewerToken: mint("viewer"),
    userId,
  };
}

const ACTION_INPUT = { command: "rm -rf build", cwd: "/srv/app" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

function approvalBody(workspaceId: string, overrides: Record<string, unknown> = {}) {
  return {
    workspaceId,
    tool: "shell",
    action: "exec",
    target: "build-host-01",
    input: ACTION_INPUT,
    hostDigest: HOST_DIGEST,
    kind: "tool_action",
    riskLevel: "high",
    resourceSummary: "Delete build directory",
    diffRef: "diff:42",
    contextRef: "ctx:run-7",
    requesterKind: "agent",
    requesterLabel: "Build agent",
    ...overrides,
  };
}

describe("approvals UN4 canonical slice", () => {
  let server: TestServer;
  let seeded: Seeded;

  before(async () => {
    server = await startTestServer();
    seeded = await seedWorkspace(server, "un4-approvals@example.test");
  });

  after(async () => {
    await server.close();
  });

  async function create(overrides: Record<string, unknown> = {}): Promise<ApprovalShape> {
    const response = await api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId, overrides),
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.approval;
  }

  it("creates and reads canonical fields", async () => {
    const approval = await create();
    assert.equal(approval.kind, "tool_action");
    assert.equal(approval.riskLevel, "high");
    assert.equal(approval.canonicalStatus, "pending");
    assert.deepEqual(approval.requester, { id: seeded.userId, kind: "agent", label: "Build agent" });
    assert.deepEqual(approval.resource, {
      summary: "Delete build directory",
      diffRef: "diff:42",
      contextRef: "ctx:run-7",
    });
    assert.deepEqual(approval.stepUp, { required: false, methods: [] });
    assert.equal(approval.decision, null);
    assert.equal(approval.cancelled, null);
    assert.equal(approval.auditRef, null);

    const single = await api<{ approval: ApprovalShape }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals/${approval.id}`,
      { token: seeded.viewerToken },
    );
    assert.equal(single.status, 200);
    assert.equal(single.body.approval.id, approval.id);
    assert.equal(single.body.approval.resource.contextRef, "ctx:run-7");

    const listed = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${seeded.workspaceId}&kind=tool_action`,
      { token: seeded.viewerToken },
    );
    assert.equal(listed.status, 200);
    assert.ok(listed.body.approvals.some((row) => row.id === approval.id));
  });

  it("idempotent double-decide returns the prior result and writes one audit entry", async () => {
    const approval = await create({ kind: "spend", riskLevel: "medium", resourceSummary: "Spend $20" });
    const decided = await api<{ approval: ApprovalShape; idempotent: boolean }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      {
        token: seeded.approverToken,
        body: { decision: "approve", reason: "token=supersecret123 approved", idempotencyKey: "idem-approve" },
      },
    );
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.idempotent, false);
    const record = decided.body.approval;
    assert.equal(record.status, "approved");
    assert.equal(record.canonicalStatus, "approved");
    assert.equal(record.decision?.outcome, "approve");
    assert.equal(record.decision?.idempotencyKey, "idem-approve");
    assert.equal(record.decision?.reason, "token=[REDACTED] approved");
    assert.match(record.auditRef ?? "", /^aud_/);
    assert.match(record.receiptRef ?? "", /^approval_receipt:/);

    const replay = await api<{ approval: ApprovalShape; idempotent: boolean }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      {
        token: seeded.approverToken,
        body: { decision: "approve", reason: "ignored", idempotencyKey: "idem-approve" },
      },
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent, true);
    assert.equal(replay.body.approval.decidedAt, record.decidedAt);

    const conflicting = await api(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      {
        token: seeded.approverToken,
        body: { decision: "deny", idempotencyKey: "different-key" },
      },
    );
    assert.equal(conflicting.status, 409);

    const auditRows = server.repo.listApprovalAudit(seeded.workspaceId, approval.id);
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0]?.action, "approve");
    assert.equal(auditRows[0]?.reason, "token=[REDACTED] approved");
    assert.ok(!JSON.stringify(auditRows).includes("supersecret123"));
  });

  it("deny wins: a denied approval cannot be approved later", async () => {
    const approval = await create({ riskLevel: "medium" });
    const denied = await api<{ approval: ApprovalShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { token: seeded.approverToken, body: { decision: "deny", reason: "too risky", idempotencyKey: "deny-1" } },
    );
    assert.equal(denied.status, 200);
    assert.equal(denied.body.approval.status, "refused");
    assert.equal(denied.body.approval.canonicalStatus, "denied");
    assert.equal(denied.body.approval.decision?.outcome, "deny");

    const approve = await api(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { token: seeded.approverToken, body: { decision: "approve", idempotencyKey: "approve-2" } },
    );
    assert.equal(approve.status, 409);
    const row = server.repo.approvalById(approval.id);
    assert.equal(row?.status, "refused");
    assert.equal(row?.cancelledAt, null);

    const denyReplay = await api<{ idempotent: boolean; approval: ApprovalShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { token: seeded.approverToken, body: { decision: "deny", idempotencyKey: "deny-1" } },
    );
    assert.equal(denyReplay.status, 200);
    assert.equal(denyReplay.body.idempotent, true);
  });

  it("expired approval cannot be approved", async () => {
    const approval = await create({ riskLevel: "medium" });
    const past = new Date(Date.now() - 5000).toISOString();
    server.repo.db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(past, approval.id);
    const late = await api<{ error: { code: string; details: { status: string } } }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { token: seeded.approverToken, body: { decision: "approve", idempotencyKey: "late" } },
    );
    assert.equal(late.status, 410);
    assert.equal(late.body.error.code, "gone");
    assert.equal(late.body.error.details.status, "expired");
    const row = server.repo.approvalById(approval.id);
    assert.equal(row?.status, "expired_unowned");
    assert.equal(row?.decisionSignature, null);
  });

  it("step-up is required for approval when configured", async () => {
    const approval = await create({ stepUp: { required: true, methods: ["webauthn", "totp"] } });
    assert.equal(approval.stepUp.required, true);
    assert.deepEqual(approval.stepUp.methods, ["webauthn", "totp"]);

    const session = seeded.approver;
    const decide = (
      idempotencyKey: string,
      stepUp?: { method: string; proof: string },
    ) =>
      api<{ approval?: ApprovalShape; error?: { code: string; details?: { reason?: string } } }>(
        server.baseUrl,
        "POST",
        `/api/v1/approvals/${approval.id}/decide`,
        {
          cookie: session.cookie,
          csrf: session.csrfToken,
          body: {
            decision: "approve",
            idempotencyKey,
            ...(stepUp ? { stepUp } : {}),
          },
        },
      );

    // High-risk approvals require a recent browser-session step-up before any proof is checked.
    const missing = await decide("s1");
    assert.equal(missing.status, 403);
    assert.equal(missing.body.error?.code, "step_up_required");
    assert.equal(missing.body.error?.details?.reason, "missing");

    const stepped = await api<{ stepUp: { active: boolean; method: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/step-up",
      {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { password: TEST_PASSWORD },
      },
    );
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    assert.equal(stepped.body.stepUp.active, true);

    // With a fresh session, the record's own stepUp requirement still demands a proof.
    const missingProof = await decide("s1b");
    assert.equal(missingProof.status, 403);
    assert.equal(missingProof.body.error?.code, "step_up_required");
    assert.equal(missingProof.body.error?.details?.reason, "proof_required");

    const wrongMethod = await decide("s2", { method: "sms", proof: "12345678" });
    assert.equal(wrongMethod.status, 403);
    assert.equal(wrongMethod.body.error?.code, "step_up_required");

    const rejected = await decide("s3", { method: "webauthn", proof: "short" });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error?.code, "step_up_required");

    const approved = await decide("s4", { method: "webauthn", proof: "webauthn-assertion-1234" });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approval?.decision?.stepUp?.verified, true);
    assert.equal(approved.body.approval?.decision?.stepUp?.method, "webauthn");
    assert.match(approved.body.approval?.decision?.stepUp?.proofDigest ?? "", /^[0-9a-f]{64}$/);
    assert.equal(
      approved.body.approval?.decision?.stepUp?.proofDigest,
      sha256Hex("webauthn-assertion-1234"),
    );
    assert.ok(!JSON.stringify(approved.body).includes("webauthn-assertion-1234"));
  });

  it("cancels pending approvals and is idempotent with the same key", async () => {
    const approval = await create({ kind: "mail_send", riskLevel: "medium", resourceSummary: "Send mail" });
    const cancelled = await api<{ approval: ApprovalShape; idempotent: boolean }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/cancel`,
      { token: seeded.approverToken, body: { reason: "withdrawn", idempotencyKey: "cancel-1" } },
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.idempotent, false);
    assert.equal(cancelled.body.approval.canonicalStatus, "cancelled");
    assert.equal(cancelled.body.approval.cancelled?.reason, "withdrawn");

    const replay = await api<{ idempotent: boolean }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/cancel`,
      { token: seeded.approverToken, body: { idempotencyKey: "cancel-1" } },
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent, true);

    const late = await api(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { token: seeded.approverToken, body: { decision: "approve", idempotencyKey: "a" } },
    );
    assert.equal(late.status, 409);

    const listed = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${seeded.workspaceId}&status=cancelled`,
      { token: seeded.viewerToken },
    );
    assert.ok(listed.body.approvals.some((row) => row.id === approval.id));
    assert.equal(server.repo.listApprovalAudit(seeded.workspaceId, approval.id)[0]?.action, "cancel");
  });

  it("audit is append-only and tamper is detected by verify", async () => {
    const workspace = await seedWorkspace(server, `verify-${randomUUID()}@example.test`);
    const created = await api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: workspace.approverToken,
      body: approvalBody(workspace.workspaceId, { kind: "release", riskLevel: "medium" }),
    });
    assert.equal(created.status, 201);
    const decided = await api<{ approval: ApprovalShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${created.body.approval.id}/decide`,
      { token: workspace.approverToken, body: { decision: "approve", idempotencyKey: "v1" } },
    );
    assert.equal(decided.status, 200);

    const verifyOk = await api<{ valid: boolean; auditValid: boolean; auditCount: number }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals/verify?workspaceId=${workspace.workspaceId}`,
      { token: workspace.viewerToken },
    );
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.valid, true);
    assert.equal(verifyOk.body.auditValid, true);
    assert.equal(verifyOk.body.auditCount, 1);

    // The append-only trigger refuses an update to the audit row.
    assert.throws(() =>
      server.repo.db
        .prepare("UPDATE approval_audit SET reason = 'rewritten' WHERE workspace_id = ?")
        .run(workspace.workspaceId),
    );

    // Tampering with the approval row is caught by the record digest.
    server.repo.db
      .prepare("UPDATE approvals SET decision_note = 'rewritten' WHERE id = ?")
      .run(created.body.approval.id);
    const verifyRecord = await api<{ valid: boolean; recordsReason: string | null; auditValid: boolean }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals/verify?workspaceId=${workspace.workspaceId}`,
      { token: workspace.viewerToken },
    );
    assert.equal(verifyRecord.body.valid, false);
    assert.equal(verifyRecord.body.recordsReason, "record_digest_mismatch");
    assert.equal(verifyRecord.body.auditValid, true);

    // Bypassing the trigger (as a privileged disk attacker could) still breaks the hash chain.
    server.repo.db.exec("DROP TRIGGER approval_audit_append_only_update");
    server.repo.db
      .prepare("UPDATE approval_audit SET reason = 'rewritten' WHERE workspace_id = ?")
      .run(workspace.workspaceId);
    const verifyAudit = await api<{ valid: boolean; auditValid: boolean; auditReason: string | null }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals/verify?workspaceId=${workspace.workspaceId}`,
      { token: workspace.viewerToken },
    );
    assert.equal(verifyAudit.body.valid, false);
    assert.equal(verifyAudit.body.auditValid, false);
    assert.equal(verifyAudit.body.auditReason, "hash_mismatch");
  });
});

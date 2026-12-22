/**
 * High-risk approval step-up.
 *
 * A high-risk approve decision is refused (403 `step_up_required`) until the
 * deciding browser session re-authenticates; the timestamp is persisted on the
 * session so a restart inside the TTL keeps the approval allowed. Non-high-risk
 * approvals and deny decisions keep their previous behaviour, and the
 * high-risk sets are configurable.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-step-up.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { Repository } from "../src/db/repository.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { TEST_PASSWORD, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

const ACTION_INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

interface ApprovalShape {
  id: string;
  status: string;
  riskLevel: string;
}

async function createApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  riskLevel: string,
): Promise<ApprovalShape> {
  const response = await api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: {
      workspaceId,
      tool: "shell",
      action: "deploy",
      target: "prod",
      input: ACTION_INPUT,
      hostDigest: HOST_DIGEST,
      riskLevel,
      ttlSeconds: 600,
    },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

function decide(server: TestServer, session: AuthSession, approvalId: string) {
  return api<{ approval: ApprovalShape; error?: { code: string; details?: { reason?: string } } }>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    { cookie: session.cookie, csrf: session.csrfToken, body: { decision: "approve", reason: "test" } },
  );
}

test("high-risk approval is refused without step-up and allowed after re-authentication", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "stepup@example.test");
    const workspace = await createWorkspace(server, session, "Step-Up WS");
    const approval = await createApproval(server, session, workspace.id, "high");

    const refused = await decide(server, session, approval.id);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "missing");

    // Wrong password is not a re-authentication.
    const wrong = await api(server.baseUrl, "POST", "/api/v1/auth/step-up", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { password: "wrong-password" },
    });
    assert.equal(wrong.status, 401);

    const stepped = await api<{ stepUp: { active: boolean; expiresAt: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/step-up",
      { cookie: session.cookie, csrf: session.csrfToken, body: { password: TEST_PASSWORD } },
    );
    assert.equal(stepped.status, 200);
    assert.equal(stepped.body.stepUp.active, true);

    const allowed = await decide(server, session, approval.id);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("expired step-up is refused and reports the reason", async () => {
  const server = await startTestServer({ approvalStepUp: { enabled: true, ttlSeconds: 60, riskLevels: ["high", "critical"], kinds: [] } });
  try {
    const session = await registerUser(server, "expired@example.test");
    const workspace = await createWorkspace(server, session, "Expired WS");
    const approval = await createApproval(server, session, workspace.id, "critical");
    const stepped = await api(server.baseUrl, "POST", "/api/v1/auth/step-up", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { password: TEST_PASSWORD },
    });
    assert.equal(stepped.status, 200);

    // Move the persisted timestamp outside the TTL.
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    server.repo.db
      .prepare("UPDATE sessions SET step_up_at = ? WHERE user_id = ?")
      .run(old, session.user.id);

    const refused = await decide(server, session, approval.id);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "expired");
  } finally {
    await server.close();
  }
});

test("non-high-risk approvals approve without step-up", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "medium@example.test");
    const workspace = await createWorkspace(server, session, "Medium WS");
    const approval = await createApproval(server, session, workspace.id, "medium");
    const allowed = await decide(server, session, approval.id);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("deny decisions are never blocked by step-up", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "deny@example.test");
    const workspace = await createWorkspace(server, session, "Deny WS");
    const approval = await createApproval(server, session, workspace.id, "high");
    const denied = await api<{ approval: ApprovalShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approval.id}/decide`,
      { cookie: session.cookie, csrf: session.csrfToken, body: { decision: "deny", reason: "no" } },
    );
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(denied.body.approval.status, "refused");
  } finally {
    await server.close();
  }
});

test("the high-risk risk levels are configurable", async () => {
  const server = await startTestServer({
    approvalStepUp: { enabled: true, ttlSeconds: 300, riskLevels: ["critical"], kinds: [] },
  });
  try {
    const session = await registerUser(server, "config@example.test");
    const workspace = await createWorkspace(server, session, "Config WS");
    const approval = await createApproval(server, session, workspace.id, "high");
    const allowed = await decide(server, session, approval.id);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  } finally {
    await server.close();
  }
});

test("a restart inside the TTL keeps the persisted step-up", () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-stepup-"));
  const dbPath = join(dir, "stepup.sqlite");
  try {
    const now = new Date();
    const first = new Repository(dbPath);
    const user = first.createUser({
      id: `usr_${randomUUID()}`,
      email: `restart-${randomUUID()}@example.test`,
      name: "restart",
      passwordHash: "not-used",
      createdAt: now.toISOString(),
    });
    const session = first.createSession({
      id: `ses_${randomUUID()}`,
      userId: user.id,
      tokenHash: sha256Hex(`token-${randomUUID()}`),
      csrfHash: sha256Hex(`csrf-${randomUUID()}`),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
    });
    assert.equal(session.stepUpAt, null);
    first.markSessionStepUp(session.id, now.toISOString(), "password");
    first.close();

    const second = new Repository(dbPath);
    try {
      const reopened = second.sessionById(session.id);
      assert.equal(reopened?.stepUpAt, now.toISOString());
      assert.equal(reopened?.stepUpMethod, "password");
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * m-of-n quorum on the control-plane approval queue.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-quorum.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, addMemberOrFail, type AuthSession } from "./auth-helpers.ts";

const INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(INPUT));

interface ApprovalShape {
  id: string;
  status: string;
  quorum: { m: number; n: number; met: number; approvers: string[]; satisfied: boolean } | null;
}

async function make(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  quorum: unknown,
  riskLevel = "low",
): Promise<ApprovalShape> {
  const res = await api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { workspaceId, tool: "shell", action: "deploy", target: "prod", input: INPUT, hostDigest: HOST_DIGEST, riskLevel, ttlSeconds: 600, quorum },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.approval;
}

function vote(server: TestServer, session: AuthSession, id: string, decision: "approve" | "deny", key?: string) {
  return api<{ approval: ApprovalShape; quorum?: { met: number }; error?: { code: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${id}/decide`,
    { cookie: session.cookie, csrf: session.csrfToken, body: { decision, reason: "test", ...(key ? { idempotencyKey: key } : {}) } },
  );
}

async function workspaceWithTwoApprovers(server: TestServer) {
  const first = await registerUser(server, `q${Date.now()}@example.test`);
  const ws = await createWorkspace(server, first, "Quorum WS");
  const secondEmail = `q2-${Date.now()}@example.test`;
  await registerUser(server, secondEmail);
  await addMemberOrFail(server, first, ws.id, secondEmail, "approver");
  const second = await api<{ user: { id: string } }>(server.baseUrl, "POST", "/api/v1/auth/login", {
    body: { email: secondEmail, password: "correct-horse-battery-staple" },
  }).then(async (login) => {
    const r = await api<{ user: { id: string }; csrfToken: string }>(server.baseUrl, "POST", "/api/v1/auth/login", {
      body: { email: secondEmail, password: "correct-horse-battery-staple" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const cookie = r.setCookie.map((c) => c.split(";")[0]).join("; ");
    return { ...r.body, cookie } as unknown as AuthSession;
  });
  return { first, second, ws };
}

test("m-of-n completes only at m distinct approvers", async () => {
  const server = await startTestServer();
  try {
    const { first, second, ws } = await workspaceWithTwoApprovers(server);
    const approval = await make(server, first, ws.id, { m: 2, n: 3 });
    const one = await vote(server, first, approval.id, "approve");
    assert.equal(one.status, 202, JSON.stringify(one.body));
    assert.equal(one.body.approval.status, "pending");
    assert.equal(one.body.quorum?.met, 1);
    const two = await vote(server, second, approval.id, "approve");
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.equal(two.body.approval.status, "approved");
    assert.equal(two.body.approval.quorum?.met, 2);
  } finally {
    await server.close();
  }
});

test("duplicate approver vote is refused and does not count", async () => {
  const server = await startTestServer();
  try {
    const { first, ws } = await workspaceWithTwoApprovers(server);
    const approval = await make(server, first, ws.id, { m: 2, n: 2 });
    assert.equal((await vote(server, first, approval.id, "approve", "k1")).status, 202);
    const dup = await vote(server, first, approval.id, "approve", "k2");
    assert.equal(dup.status, 409, JSON.stringify(dup.body));
    const repl = await vote(server, first, approval.id, "approve", "k1");
    assert.equal(repl.status, 202, JSON.stringify(repl.body));
    assert.equal(repl.body.quorum?.met, 1);
  } finally {
    await server.close();
  }
});

test("deny wins and closes the record immediately", async () => {
  const server = await startTestServer();
  try {
    const { first, second, ws } = await workspaceWithTwoApprovers(server);
    const approval = await make(server, first, ws.id, { m: 3, n: 3 });
    assert.equal((await vote(server, first, approval.id, "approve", "a")).status, 202);
    const denied = await vote(server, second, approval.id, "deny", "d");
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.notEqual(denied.body.approval.status, "pending");
    assert.notEqual(denied.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("malformed quorum is rejected at intake", async () => {
  const server = await startTestServer();
  try {
    const { first, ws } = await workspaceWithTwoApprovers(server);
    for (const bad of [{ m: 0, n: 2 }, { m: 3, n: 2 }, { m: 1 }]) {
      const res = await api(server.baseUrl, "POST", "/api/v1/approvals", {
        cookie: first.cookie,
        csrf: first.csrfToken,
        body: { workspaceId: ws.id, tool: "shell", action: "deploy", target: "prod", input: INPUT, hostDigest: HOST_DIGEST, quorum: bad },
      });
      assert.equal(res.status, 400, JSON.stringify(res.body));
    }
    const ok = await make(server, first, ws.id, "2-of-2");
    assert.deepEqual(ok.quorum && { m: ok.quorum.m, n: ok.quorum.n }, { m: 2, n: 2 });
  } finally {
    await server.close();
  }
});

test("votes and completion survive a server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-quorum-restart-"));
  const dbPath = join(dir, "restart.sqlite");
  const one = await startTestServer({ dbPath });
  const { first, second, ws } = await workspaceWithTwoApprovers(one);
  const approval = await make(one, first, ws.id, { m: 2, n: 2 });
  assert.equal((await vote(one, first, approval.id, "approve", "r1")).status, 202);
  await one.close();

  const two = await startTestServer({ dbPath });
  try {
    const after = await vote(two, second, approval.id, "approve", "r2");
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(after.body.approval.status, "approved");
    assert.equal(after.body.approval.quorum?.met, 2);
  } finally {
    await two.close();
  }
});

test("step-up is still enforced for each high-risk quorum vote", async () => {
  const server = await startTestServer();
  try {
    const { first, ws } = await workspaceWithTwoApprovers(server);
    const approval = await make(server, first, ws.id, { m: 2, n: 2 }, "high");
    const refused = await vote(server, first, approval.id, "approve", "s1");
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
  } finally {
    await server.close();
  }
});

test("non-quorum approvals keep their single-approver behaviour", async () => {
  const server = await startTestServer();
  try {
    const { first, ws } = await workspaceWithTwoApprovers(server);
    const approval = await make(server, first, ws.id, undefined);
    assert.equal(approval.quorum, null);
    const decided = await vote(server, first, approval.id, "approve");
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

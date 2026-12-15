/**
 * S2 approvals: intake, the 45s window, signed decisions, fail-closed expiry,
 * role checks and the live SSE stream.
 *
 * Rows are written through the repository so expiry can be tested against a
 * row whose window really closed, and every HTTP call runs through the real
 * app and its guards.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex, verifyCanonical } from "../src/lib/crypto.ts";
import { ApprovalClient } from "../src/approvals/client.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface ApprovalDtoShape {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  hostDigest: string;
  ruleId: string | null;
  ttlSeconds: number;
  requestedAt: string;
  expiresAt: string;
  status: "pending" | "approved" | "refused" | "expired" | "expired_unowned";
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  decisionSignature: string | null;
  secondsRemaining: number;
}

interface Seeded {
  workspaceId: string;
  approverToken: string;
  viewerToken: string;
  sessionCookie: string;
  csrfToken: string;
  userId: string;
}

function newToken(): string {
  return randomBytes(24).toString("base64url");
}

function seedWorkspace(server: TestServer, ownerEmail: string): Seeded {
  const now = new Date().toISOString();
  const userId = `usr_${randomUUID()}`;
  server.repo.createUser({
    id: userId,
    email: ownerEmail,
    name: ownerEmail.split("@")[0] as string,
    passwordHash: sha256Hex(newToken()),
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: `wsp_${randomUUID()}`,
    name: "Approval Test Workspace",
    slug: `approval-${randomUUID()}`,
    createdBy: userId,
    createdAt: now,
  });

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

  const sessionToken = newToken();
  const csrfToken = newToken();
  server.repo.createSession({
    id: `ses_${randomUUID()}`,
    userId,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrfToken),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  return {
    workspaceId: workspace.id,
    approverToken: mint("approver"),
    viewerToken: mint("viewer"),
    sessionCookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrfToken}`,
    csrfToken,
    userId,
  };
}

const ACTION_INPUT = { command: "rm -rf build", cwd: "/srv/app" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

function approvalBody(workspaceId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workspaceId,
    tool: "shell",
    action: "exec",
    target: "build-host-01",
    input: ACTION_INPUT,
    hostDigest: HOST_DIGEST,
    ...overrides,
  };
}

describe("approvals", () => {
  let server: TestServer;
  let seeded: Seeded;

  before(async () => {
    server = await startTestServer();
    seeded = seedWorkspace(server, "approvals@example.test");
  });

  after(async () => {
    await server.close();
  });

  it("creates a pending approval with a 45-second window", async () => {
    const response = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId),
    });
    assert.equal(response.status, 201);
    const approval = response.body.approval;
    assert.equal(approval.status, "pending");
    assert.equal(approval.ttlSeconds, 45);
    assert.equal(approval.hostDigest, HOST_DIGEST);
    assert.deepEqual(approval.input, ACTION_INPUT);
    assert.equal(Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt), 45_000);
    assert.ok(approval.secondsRemaining >= 44 && approval.secondsRemaining <= 45);

    const stored = server.repo.approvalById(approval.id);
    assert.equal(stored?.requestedBy, seeded.userId);
    assert.deepEqual(
      server.repo.listEvents(seeded.workspaceId).map((event) => event.type).slice(0, 1),
      ["approval.requested"],
    );
  });

  it("rejects a missing or mismatched host digest", async () => {
    const missing = await api(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: { ...approvalBody(seeded.workspaceId), hostDigest: undefined },
    });
    assert.equal(missing.status, 400);

    const forged = await api(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId, { hostDigest: sha256Hex("not-the-action") }),
    });
    assert.equal(forged.status, 400);

    const wrongTtl = await api(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId, { ttlSeconds: 0 }),
    });
    assert.equal(wrongTtl.status, 400);
  });

  it("approves inside the window with a signature over the action hash", async () => {
    const created = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId),
    });
    const approvalId = created.body.approval.id;

    const decided = await api<{ approval: ApprovalDtoShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${approvalId}/decide`,
      { token: seeded.approverToken, body: { decision: "approve", note: "reviewed the rm target" } },
    );
    assert.equal(decided.status, 200);
    const approval = decided.body.approval;
    assert.equal(approval.status, "approved");
    assert.equal(approval.decidedBy, seeded.userId);
    assert.equal(approval.decisionNote, "reviewed the rm target");
    assert.equal(approval.secondsRemaining, 0);
    assert.ok(approval.decisionSignature?.startsWith("ed25519:"));

    const key = server.repo.workspaceKey(seeded.workspaceId);
    assert.ok(key);
    const actionHash = sha256Hex(
      canonicalizeJcs({ tool: approval.tool, action: approval.action, target: approval.target, input: approval.input }),
    );
    const payload = {
      approvalId: approval.id,
      decision: "approve",
      decidedAt: approval.decidedAt,
      decidedBy: approval.decidedBy,
      tool: approval.tool,
      action: approval.action,
      target: approval.target,
      actionHash,
      alg: "ed25519",
    };
    assert.equal(verifyCanonical(payload, approval.decisionSignature as string, key.publicKeyPem), true);

    const tampered = { ...payload, decision: "refuse" };
    assert.equal(verifyCanonical(tampered, approval.decisionSignature as string, key.publicKeyPem), false);

    const ticket = JSON.parse(
      (server.repo.approvalById(approvalId) as { decisionTicketJson: string }).decisionTicketJson,
    ) as Record<string, unknown>;
    assert.equal(ticket.ticketVersion, "lokahi.s2.v1");
    assert.equal(ticket.actionHash, actionHash);
    assert.equal(ticket.alg, "ed25519");
    assert.equal(ticket.signature, approval.decisionSignature);

    const decidedEvent = server.repo
      .listEvents(seeded.workspaceId)
      .find((event) => event.type === "approval.decided");
    assert.ok(decidedEvent, "the decision is published as an event");
    assert.equal((JSON.parse(decidedEvent.payloadJson) as { id: string }).id, approvalId);

    const again = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      token: seeded.approverToken,
      body: { decision: "refuse" },
    });
    assert.equal(again.status, 409);
  });

  it("refuses a decision after the window with 410 and marks the row expired_unowned", async () => {
    const past = new Date(Date.now() - 120_000).toISOString();
    const expiredAt = new Date(Date.now() - 75_000).toISOString();
    const row = server.repo.createApproval({
      id: `apr_${randomUUID()}`,
      workspaceId: seeded.workspaceId,
      tool: "shell",
      action: "exec",
      target: "build-host-01",
      inputJson: JSON.stringify(ACTION_INPUT),
      hostDigest: HOST_DIGEST,
      ttlSeconds: 1,
      requestedAt: past,
      expiresAt: expiredAt,
      requestedBy: seeded.userId,
    });

    const decided = await api(server.baseUrl, "POST", `/api/v1/approvals/${row.id}/decide`, {
      token: seeded.approverToken,
      body: { decision: "approve" },
    });
    assert.equal(decided.status, 410);
    assert.equal(server.repo.approvalById(row.id)?.status, "expired_unowned");
    assert.equal(server.repo.approvalById(row.id)?.decisionSignature, null);
  });

  it("forbids a viewer from deciding and requires CSRF for a session", async () => {
    const created = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: seeded.approverToken,
      body: approvalBody(seeded.workspaceId),
    });
    const approvalId = created.body.approval.id;

    const viewer = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      token: seeded.viewerToken,
      body: { decision: "approve" },
    });
    assert.equal(viewer.status, 403);

    const noCsrf = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      cookie: seeded.sessionCookie,
      body: { decision: "approve" },
    });
    assert.equal(noCsrf.status, 403);

    const missing = await api(server.baseUrl, "POST", `/api/v1/approvals/apr_missing/decide`, {
      token: seeded.approverToken,
      body: { decision: "approve" },
    });
    assert.equal(missing.status, 404);
  });

  it("lists approvals truthfully, expiring stale rows first", async () => {
    const workspace = seedWorkspace(server, `paging-${randomUUID()}@example.test`);
    const live = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: workspace.approverToken,
      body: approvalBody(workspace.workspaceId),
    });
    const stale = server.repo.createApproval({
      id: `apr_${randomUUID()}`,
      workspaceId: workspace.workspaceId,
      tool: "gpu_compute",
      action: "launch",
      target: "gpu:0",
      inputJson: JSON.stringify({ minutes: 30 }),
      hostDigest: sha256Hex(canonicalizeJcs({ minutes: 30 })),
      ttlSeconds: 45,
      requestedAt: new Date(Date.now() - 300_000).toISOString(),
      expiresAt: new Date(Date.now() - 255_000).toISOString(),
      requestedBy: workspace.userId,
    });

    const listed = await api<{ approvals: ApprovalDtoShape[]; serverTime: string }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${workspace.workspaceId}`,
      { token: workspace.viewerToken },
    );
    assert.equal(listed.status, 200);
    assert.ok(listed.body.serverTime.length > 0);
    const byId = new Map(listed.body.approvals.map((entry) => [entry.id, entry]));
    assert.equal(byId.get(live.body.approval.id)?.status, "pending");
    assert.equal(byId.get(stale.id)?.status, "expired_unowned");
    assert.equal(byId.get(stale.id)?.secondsRemaining, 0);

    const pending = await api<{ approvals: ApprovalDtoShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${workspace.workspaceId}&status=pending`,
      { token: workspace.viewerToken },
    );
    assert.deepEqual(
      pending.body.approvals.map((entry) => entry.id),
      [live.body.approval.id],
    );

    const badStatus = await api(server.baseUrl, "GET", `/api/v1/approvals?workspaceId=${workspace.workspaceId}&status=nope`, {
      token: workspace.viewerToken,
    });
    assert.equal(badStatus.status, 400);
  });

  it("streams the first SSE frame within two seconds of a request", async () => {
    const workspace = seedWorkspace(server, `sse-${randomUUID()}@example.test`);
    const controller = new AbortController();
    try {
      const stream = await fetch(`${server.baseUrl}/api/v1/events?workspaceId=${workspace.workspaceId}`, {
        headers: { cookie: workspace.sessionCookie, accept: "text/event-stream" },
        signal: controller.signal,
      });
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.equal(stream.headers.get("cache-control"), "no-store");
      const reader = (stream.body as ReadableStream<Uint8Array>).getReader();

      const created = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
        token: workspace.approverToken,
        body: approvalBody(workspace.workspaceId),
      });
      assert.equal(created.status, 201);

      const text = await readUntil(reader, "approval.requested", 2_000);
      assert.match(text, /^event: dirgha\n/);
      const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
      assert.ok(dataLine);
      const event = JSON.parse((dataLine as string).slice("data: ".length)) as {
        type: string;
        payload: { id: string };
      };
      assert.equal(event.type, "approval.requested");
      assert.equal(event.payload.id, created.body.approval.id);
      assert.match(text, /\nid: evt_[0-9a-f]+/);
      await reader.cancel();
    } finally {
      controller.abort();
    }
  });

  it("replays a stored event to a client that connects afterwards", async () => {
    const workspace = seedWorkspace(server, `replay-${randomUUID()}@example.test`);
    const created = await api<{ approval: ApprovalDtoShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
      token: workspace.approverToken,
      body: approvalBody(workspace.workspaceId),
    });
    assert.equal(created.status, 201);

    const controller = new AbortController();
    try {
      const stream = await fetch(`${server.baseUrl}/api/v1/events?workspaceId=${workspace.workspaceId}`, {
        headers: { cookie: workspace.sessionCookie },
        signal: controller.signal,
      });
      const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
      const text = await readUntil(reader, "approval.requested", 2_000);
      assert.match(text, /event: dirgha/);
      await reader.cancel();
    } finally {
      controller.abort();
    }
  });

  it("requires an identity for the event stream", async () => {
    const response = await api(server.baseUrl, "GET", `/api/v1/events?workspaceId=${seeded.workspaceId}`);
    assert.equal(response.status, 401);
  });

  it("decides through the CLI client with a bearer token", async () => {
    const client = new ApprovalClient({ baseUrl: server.baseUrl, token: seeded.approverToken });
    const created = await client.requestApproval({
      workspaceId: seeded.workspaceId,
      tool: "git",
      action: "push",
      target: "origin/main",
      input: { branch: "feat/x" },
      hostDigest: sha256Hex(canonicalizeJcs({ branch: "feat/x" })),
    });
    assert.equal(created.status, "pending");
    const decided = await client.refuse(created.id, "push goes through the release train");
    assert.equal(decided.status, "refused");
    assert.ok(decided.decisionSignature?.startsWith("ed25519:"));

    await assert.rejects(
      () => client.decide(created.id, "approve"),
      (error: unknown) => (error as { status: number }).status === 409,
    );
  });
});

/** Read frames until one contains `marker`, or fail after `timeoutMs`. */
async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
  timeoutMs: number,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (!buffer.includes(marker) && Date.now() < deadline) {
    const chunk = await withTimeout(reader.read(), deadline - Date.now());
    if (!chunk || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  if (!buffer.includes(marker)) {
    throw new Error(`no SSE frame containing "${marker}" within ${timeoutMs}ms; got: ${buffer.slice(0, 400)}`);
  }
  return buffer;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(10, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

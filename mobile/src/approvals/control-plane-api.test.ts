/**
 * The mobile control-plane bridge is tested against a real local HTTP server:
 * status/error mapping, canonical field mapping, idempotency/baseVersion
 * propagation, and the fail-closed cases.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { controlPlaneApprovalSummary, createControlPlaneApprovalApi } from "./control-plane-api.ts";

const NOW = Date.parse("2026-12-19T00:30:00.000Z");

function dto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "shell",
    action: "exec",
    target: "host",
    hostDigest: "a".repeat(64),
    status: "pending",
    canonicalStatus: "pending",
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T01:00:00.000Z",
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

type Handler = (
  request: IncomingMessage,
  body: unknown,
) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

async function start(handler: Handler): Promise<{ baseUrl: string; calls: Call[]; close: () => Promise<void> }> {
  const calls: Call[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += String(chunk);
    });
    request.on("end", () => {
      void (async () => {
        const body = raw.length > 0 ? (JSON.parse(raw) as unknown) : undefined;
        calls.push({
          method: request.method ?? "GET",
          path: request.url ?? "",
          authorization: request.headers.authorization,
          body,
        });
        const result = await handler(request, body);
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(JSON.stringify(result.body));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server has no port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

test("maps canonical fields without inventing values", () => {
  const mapped = controlPlaneApprovalSummary(
    dto({
      canonicalStatus: "denied",
      status: "refused",
      action: {
        tool: "shell",
        action: "exec",
        target: "host",
        inputDigest: "d".repeat(64),
      },
      resource: { summary: "Run a command", diffRef: null, contextRef: null },
      decision: {
        outcome: "deny",
        decidedBy: "u1",
        decidedAt: "2026-12-19T00:20:00.000Z",
        reason: "too much",
      },
      quorum: { m: 2, n: 3, met: 1, approvers: ["u1"], satisfied: false },
      votes: [
        { approverId: "u1", decision: "approve", decidedAt: "2026-12-19T00:10:00.000Z" },
        { approverId: "u2", decision: "wat" },
      ],
    }),
    NOW,
  );
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  assert.deepEqual(mapped.approval, {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "shell",
    action: "exec",
    target: "host",
    summary: "Run a command",
    status: "refused",
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T01:00:00.000Z",
    version: "d".repeat(64),
    decidedAt: "2026-12-19T00:20:00.000Z",
    decidedBy: "u1",
    quorum: { m: 2, n: 3 },
    votes: [
      {
        approverId: "u1",
        decision: "approve",
        decidedAt: "2026-12-19T00:10:00.000Z",
        reason: null,
      },
    ],
  });
});

test("leaves absent optional fields absent and pending past its window expires", () => {
  const minimal = controlPlaneApprovalSummary(dto(), NOW);
  assert.equal(minimal.ok, true);
  if (!minimal.ok) return;
  assert.equal("summary" in minimal.approval, false);
  assert.equal("runId" in minimal.approval, false);
  assert.equal("quorum" in minimal.approval, false);
  assert.equal("votes" in minimal.approval, false);
  assert.equal(minimal.approval.version, "a".repeat(64));
  assert.equal(minimal.approval.decidedAt, null);
  assert.equal(minimal.approval.decidedBy, null);

  const late = controlPlaneApprovalSummary(
    dto({ expiresAt: "2026-12-19T00:20:00.000Z" }),
    NOW,
  );
  assert.equal(late.ok, true);
  if (late.ok) assert.equal(late.approval.status, "expired");
});

test("fails closed on a record the mobile sheet cannot present honestly", () => {
  for (const [record, reason] of [
    [dto({ id: "" }), "missing_id"],
    [dto({ expiresAt: undefined }), "missing_window"],
    [dto({ expiresAt: "not-a-date" }), "invalid_window"],
    [dto({ tool: "" }), "missing_action"],
    [dto({ canonicalStatus: "mystery", status: "mystery" }), "unsupported_status"],
  ] as const) {
    const mapped = controlPlaneApprovalSummary(record, NOW);
    assert.equal(mapped.ok, false);
    if (!mapped.ok) assert.equal(mapped.reason, reason);
  }
});

test("GET maps 200, 401, 404, retryable and non-retryable errors", async () => {
  const server = await start((request) => {
    if (request.url === "/api/v1/approvals/apr_1") return { status: 200, body: { approval: dto() } };
    if (request.url === "/api/v1/approvals/denied") {
      return { status: 401, body: { error: { code: "unauthenticated", message: "Authentication required" } } };
    }
    if (request.url === "/api/v1/approvals/missing") {
      return { status: 404, body: { error: { code: "not_found", message: "Approval not found" } } };
    }
    if (request.url === "/api/v1/approvals/broken") {
      return { status: 503, body: { error: { code: "unavailable", message: "Try later" } } };
    }
    return { status: 400, body: { error: { code: "bad_request", message: "Bad request" } } };
  });
  try {
    const api = createControlPlaneApprovalApi({ baseUrl: server.baseUrl, token: "tok_secret", clock: { now: () => NOW } });
    const ok = await api.get("apr_1");
    assert.equal(ok.kind, "ok");
    assert.equal(server.calls[0]?.authorization, "Bearer tok_secret");
    assert.equal((await api.get("denied")).kind, "unauthorized");
    assert.equal((await api.get("missing")).kind, "not_found");
    const retryable = await api.get("broken");
    assert.equal(retryable.kind, "error");
    if (retryable.kind === "error") {
      assert.equal(retryable.status, 503);
      assert.equal(retryable.retryable, true);
    }
    const fatal = await api.get("bad");
    assert.equal(fatal.kind, "error");
    if (fatal.kind === "error") {
      assert.equal(fatal.status, 400);
      assert.equal(fatal.retryable, false);
    }
  } finally {
    await server.close();
  }
});

test("GET maps a network failure to offline without leaking the token", async () => {
  const api = createControlPlaneApprovalApi({
    baseUrl: "https://control.invalid",
    token: "tok_secret",
    fetchImpl: (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch,
  });
  const result = await api.get("apr_1");
  assert.equal(result.kind, "offline");
  assert.equal(JSON.stringify(result).includes("tok_secret"), false);
});

test("decide sends refuse, idempotency key and baseVersion, and maps 200", async () => {
  const server = await start((request) => {
    if (request.method === "GET") {
      return { status: 200, body: { approval: dto() } };
    }
    return {
      status: 200,
      body: { approval: dto({ status: "refused", canonicalStatus: "denied", decidedAt: "2026-12-19T00:31:00.000Z", decidedBy: "u1" }), idempotent: false },
    };
  });
  try {
    const api = createControlPlaneApprovalApi({ baseUrl: server.baseUrl, token: "tok_secret", clock: { now: () => NOW } });
    const result = await api.decide({
      approvalId: "apr_1",
      decision: "deny",
      idempotencyKey: "idem-1",
      baseVersion: "a".repeat(64),
      note: "no",
    });
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") assert.equal(result.approval.status, "refused");
    const post = server.calls.find((call) => call.method === "POST");
    assert.deepEqual(post?.body, {
      decision: "refuse",
      idempotencyKey: "idem-1",
      note: "no",
      baseVersion: "a".repeat(64),
    });
  } finally {
    await server.close();
  }
});

test("decide maps 202 quorum vote as ok but still pending", async () => {
  const server = await start(() => ({
    status: 202,
    body: { approval: dto({ quorum: { m: 2, n: 3, met: 1, approvers: ["u1"], satisfied: false } }), idempotent: false },
  }));
  try {
    const api = createControlPlaneApprovalApi({ baseUrl: server.baseUrl, token: "tok_secret", clock: { now: () => NOW } });
    const result = await api.decide({ approvalId: "apr_1", decision: "approve", idempotencyKey: "v1" });
    assert.equal(result.kind, "ok");
    if (result.kind === "ok") {
      assert.equal(result.approval.status, "pending");
      assert.deepEqual(result.approval.quorum, { m: 2, n: 3 });
    }
    const post = server.calls.find((call) => call.method === "POST");
    assert.equal((post?.body as Record<string, unknown>).decision, "approve");
  } finally {
    await server.close();
  }
});

test("decide maps 401/404/410/409/500 and refreshes conflict state", async () => {
  const server = await start((request) => {
    const path = request.url ?? "";
    if (request.method === "GET") return { status: 200, body: { approval: dto({ status: "approved", canonicalStatus: "approved", decidedBy: "u2" }) } };
    if (path.includes("unauth")) return { status: 401, body: { error: { message: "Authentication required" } } };
    if (path.includes("missing")) return { status: 404, body: { error: { message: "Approval not found" } } };
    if (path.includes("closed")) return { status: 410, body: { error: { message: "The approval window has expired" } } };
    if (path.includes("conflict")) return { status: 409, body: { error: { message: "Approval is already approved" } } };
    return { status: 500, body: { error: { message: "Internal" } } };
  });
  try {
    const api = createControlPlaneApprovalApi({ baseUrl: server.baseUrl, token: "tok_secret", clock: { now: () => NOW } });
    assert.equal((await api.decide({ approvalId: "unauth", decision: "approve", idempotencyKey: "k" })).kind, "unauthorized");
    assert.equal((await api.decide({ approvalId: "missing", decision: "approve", idempotencyKey: "k" })).kind, "not_found");
    const expired = await api.decide({ approvalId: "closed", decision: "approve", idempotencyKey: "k" });
    assert.equal(expired.kind, "expired");
    if (expired.kind === "expired") assert.equal(expired.approval?.status, "approved");
    const conflict = await api.decide({ approvalId: "conflict", decision: "approve", idempotencyKey: "k" });
    assert.equal(conflict.kind, "conflict");
    if (conflict.kind === "conflict") {
      assert.equal(conflict.approval?.id, "apr_1");
      assert.equal(conflict.approval?.status, "approved");
      assert.equal(conflict.message, "Approval is already approved");
    }
    const failed = await api.decide({ approvalId: "broken", decision: "approve", idempotencyKey: "k" });
    assert.equal(failed.kind, "error");
    if (failed.kind === "error") assert.equal(failed.retryable, true);
  } finally {
    await server.close();
  }
});

test("a changed baseVersion is a conflict and never sends the decision", async () => {
  const server = await start(() => ({ status: 200, body: { approval: dto({ hostDigest: "b".repeat(64) }) } }));
  try {
    const api = createControlPlaneApprovalApi({ baseUrl: server.baseUrl, token: "tok_secret", clock: { now: () => NOW } });
    const result = await api.decide({
      approvalId: "apr_1",
      decision: "approve",
      idempotencyKey: "idem-1",
      baseVersion: "a".repeat(64),
    });
    assert.equal(result.kind, "conflict");
    if (result.kind === "conflict") {
      assert.equal(result.message, "approval_changed");
      assert.equal(result.approval?.version, "b".repeat(64));
    }
    assert.equal(server.calls.some((call) => call.method === "POST"), false);
  } finally {
    await server.close();
  }
});

test("maps canonical cancelled to its own state, never to denied or expired", () => {
  const mapped = controlPlaneApprovalSummary(
    dto({ canonicalStatus: "cancelled", status: "cancelled" }),
    NOW,
  );
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  assert.equal(mapped.approval.status, "cancelled");

  // A withdrawn record past its window stays cancelled: the window is not the
  // reason it closed.
  const late = controlPlaneApprovalSummary(
    dto({ canonicalStatus: "cancelled", status: "cancelled", expiresAt: "2026-12-19T00:20:00.000Z" }),
    NOW,
  );
  assert.equal(late.ok, true);
  if (late.ok) assert.equal(late.approval.status, "cancelled");

  // The legacy wire spelling alone is honoured too.
  const legacy = controlPlaneApprovalSummary(
    dto({ canonicalStatus: undefined, status: "cancelled" }),
    NOW,
  );
  assert.equal(legacy.ok, true);
  if (legacy.ok) assert.equal(legacy.approval.status, "cancelled");
});

test("the server's version wins over the digests and is sent as baseVersion", async () => {
  const serverVersion = "v7";
  const server = await start(() => ({
    status: 200,
    body: {
      approval: dto({
        version: serverVersion,
        hostDigest: "a".repeat(64),
        action: { tool: "shell", action: "exec", target: "host", inputDigest: "d".repeat(64) },
      }),
    },
  }));
  try {
    const api = createControlPlaneApprovalApi({
      baseUrl: server.baseUrl,
      token: "tok_secret",
      clock: { now: () => NOW },
    });
    const got = await api.get("apr_1");
    assert.equal(got.kind, "ok");
    if (got.kind === "ok") assert.equal(got.approval.version, serverVersion);

    const result = await api.decide({
      approvalId: "apr_1",
      decision: "approve",
      idempotencyKey: "idem-version",
      baseVersion: serverVersion,
    });
    assert.equal(result.kind, "ok");
    const post = server.calls.find((call) => call.method === "POST");
    assert.equal(post?.body === undefined ? undefined : (post.body as Record<string, unknown>).baseVersion, serverVersion);
  } finally {
    await server.close();
  }
});

test("a cancelled approval is a real state and never posts a decision", async () => {
  const server = await start(() => ({
    status: 200,
    body: { approval: dto({ canonicalStatus: "cancelled", status: "cancelled" }) },
  }));
  try {
    const api = createControlPlaneApprovalApi({
      baseUrl: server.baseUrl,
      token: "tok_secret",
      clock: { now: () => NOW },
    });
    const got = await api.get("apr_1");
    assert.equal(got.kind, "ok");
    if (got.kind === "ok") assert.equal(got.approval.status, "cancelled");

    const decided = await api.decide({
      approvalId: "apr_1",
      decision: "approve",
      idempotencyKey: "idem-cancelled",
      baseVersion: "a".repeat(64),
    });
    assert.equal(decided.kind, "conflict");
    if (decided.kind === "conflict") {
      assert.equal(decided.message, "already_cancelled");
      assert.equal(decided.approval?.status, "cancelled");
    }
    assert.equal(server.calls.some((call) => call.method === "POST"), false);
  } finally {
    await server.close();
  }
});

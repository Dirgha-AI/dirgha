/**
 * baseVersion compare-and-set on the control-plane decide route.
 *
 * Every case drives the real app over HTTP (real router, guards, SQLite and
 * Ed25519 keys), so the assertions are about the wire contract: the `version`
 * serialized on every approval DTO, the 409 `approval_changed` body, and the
 * guarantee that a refused precondition leaves no decision, vote, audit entry
 * or receipt behind.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-base-version.test.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import type { StepUpVerifier } from "../src/approvals/service.ts";
import { api, cookieHeader, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  loginUser,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(INPUT));
const VERSION_SHAPE = /^[0-9a-f]{64}$/;

interface QuorumShape {
  m: number;
  n: number;
  met: number;
  approvers: string[];
  satisfied: boolean;
}

interface ApprovalShape {
  id: string;
  workspaceId: string;
  status: string;
  canonicalStatus: string;
  version: string;
  decision: { outcome: string; decidedBy: string; idempotencyKey: string } | null;
  cancelled: { cancelledBy: string; idempotencyKey: string } | null;
  quorum: QuorumShape | null;
  votes: Array<{ approverId: string; decision: "approve" | "deny" }>;
  auditRef: string | null;
  receiptRef: string | null;
}

interface ErrorBody {
  error?: { code: string; message?: string; details?: Record<string, unknown> };
  approval?: ApprovalShape;
}

async function login(server: TestServer, email: string): Promise<AuthSession> {
  const response = await loginUser(server, email);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return {
    user: response.body.user,
    csrfToken: response.body.csrfToken,
    expiresAt: response.body.expiresAt,
    cookie: cookieHeader(response.setCookie),
  };
}

async function addApprover(
  server: TestServer,
  owner: AuthSession,
  workspaceId: string,
  email: string,
): Promise<AuthSession> {
  await registerUser(server, email);
  await addMemberOrFail(server, owner, workspaceId, email, "approver");
  return login(server, email);
}

/** Owner plus two real approver members, each with a session. */
async function workspaceWithApprovers(server: TestServer) {
  const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const owner = await registerUser(server, `bv-owner-${stamp}@example.test`);
  const workspace = await createWorkspace(server, owner, "Base Version WS");
  const alice = await addApprover(server, owner, workspace.id, `bv-alice-${stamp}@example.test`);
  const bob = await addApprover(server, owner, workspace.id, `bv-bob-${stamp}@example.test`);
  return { owner, workspace, alice, bob };
}

interface CreateOptions {
  quorum?: unknown;
  stepUp?: unknown;
}

function createApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  opts: CreateOptions = {},
) {
  return api<{ approval: ApprovalShape } & ErrorBody>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: {
      workspaceId,
      tool: "shell",
      action: "deploy",
      target: "prod",
      input: INPUT,
      hostDigest: HOST_DIGEST,
      riskLevel: "low",
      ttlSeconds: 600,
      ...(opts.quorum === undefined ? {} : { quorum: opts.quorum }),
      ...(opts.stepUp === undefined ? {} : { stepUp: opts.stepUp }),
    },
  });
}

async function createApprovalOrFail(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  opts: CreateOptions = {},
): Promise<ApprovalShape> {
  const response = await createApproval(server, session, workspaceId, opts);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

function decide(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  body: Record<string, unknown> = {},
) {
  return api<{ approval: ApprovalShape; quorum?: QuorumShape; idempotent?: boolean } & ErrorBody>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { decision: "approve", reason: "base-version test", ...body },
    },
  );
}

function readApproval(server: TestServer, session: AuthSession, approvalId: string) {
  return api<{ approval: ApprovalShape } & ErrorBody>(server.baseUrl, "GET", `/api/v1/approvals/${approvalId}`, {
    cookie: session.cookie,
  });
}

function auditCount(server: TestServer, workspaceId: string, approvalId: string): number {
  return server.repo.listApprovalAudit(workspaceId, approvalId).length;
}

test("version is present on every DTO, stable for identical state, and changes on decision", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id);
    assert.match(created.version, VERSION_SHAPE);

    // Read back through the single-record and list endpoints: same state,
    // same version (time alone never changes it).
    const read = await readApproval(server, owner, created.id);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.approval.version, created.version);
    const list = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${workspace.id}&status=pending`,
      { cookie: owner.cookie },
    );
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.approvals.find((row) => row.id === created.id)?.version, created.version);

    const decided = await decide(server, owner, created.id, { baseVersion: created.version });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.status, "approved");
    assert.notEqual(decided.body.approval.version, created.version);
    assert.match(decided.body.approval.version, VERSION_SHAPE);

    const after = await readApproval(server, owner, created.id);
    assert.equal(after.body.approval.version, decided.body.approval.version);
  } finally {
    await server.close();
  }
});

test("a stale baseVersion is 409 approval_changed with the current DTO and zero mutation", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id);

    const refused = await decide(server, owner, created.id, { baseVersion: "0".repeat(64) });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "approval_changed");
    assert.equal(refused.body.error?.details?.reason, "approval_changed");
    // The current record travels with the conflict so a client can re-render
    // without a second round trip; it is the version the client must retry on.
    assert.equal(refused.body.approval?.version, created.version);
    assert.equal(refused.body.approval?.canonicalStatus, "pending");

    const row = server.repo.approvalById(created.id);
    assert.equal(row?.status, "pending");
    assert.equal(row?.decidedAt, null);
    assert.equal(row?.decisionIdempotencyKey, null);
    assert.equal(row?.auditRef, null);
    assert.equal(row?.receiptRef, null);
    assert.equal(auditCount(server, workspace.id, created.id), 0);
    assert.equal(server.repo.approvalVotes(created.id).length, 0);

    // The same request with the observed version succeeds.
    const applied = await decide(server, owner, created.id, { baseVersion: created.version });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("baseVersion must be a non-empty string when present; null keeps the historic behaviour", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const first = await createApprovalOrFail(server, owner, workspace.id);

    const numeric = await decide(server, owner, first.id, { baseVersion: 42 });
    assert.equal(numeric.status, 400, JSON.stringify(numeric.body));
    assert.equal(numeric.body.error?.code, "invalid_request");
    const empty = await decide(server, owner, first.id, { baseVersion: "" });
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
    assert.equal(empty.body.error?.code, "invalid_request");
    // Nothing was decided by the refused requests.
    assert.equal(server.repo.approvalById(first.id)?.status, "pending");

    // null is "no precondition", exactly like omitting the field.
    const second = await createApprovalOrFail(server, owner, workspace.id);
    const applied = await decide(server, owner, second.id, { baseVersion: null });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("an old baseVersion after cancellation is 409 and cannot revive the record", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id);

    const cancelled = await api<{ approval: ApprovalShape } & ErrorBody>(
      server.baseUrl,
      "POST",
      `/api/v1/approvals/${created.id}/cancel`,
      {
        cookie: owner.cookie,
        csrf: owner.csrfToken,
        body: { reason: "changed my mind", idempotencyKey: "cancel-1" },
      },
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.notEqual(cancelled.body.approval.version, created.version);

    const refused = await decide(server, owner, created.id, { baseVersion: created.version });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "approval_changed");
    assert.equal(refused.body.approval?.canonicalStatus, "cancelled");
    assert.equal(refused.body.approval?.version, cancelled.body.approval.version);

    const row = server.repo.approvalById(created.id);
    assert.equal(row?.decidedAt, null);
    assert.equal(row?.decisionIdempotencyKey, null);
    assert.equal(auditCount(server, workspace.id, created.id), 1, "only the cancellation audit entry");
  } finally {
    await server.close();
  }
});

test("a quorum vote from another approver invalidates the observed baseVersion", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 3 } });

    const first = await decide(server, alice, created.id, { baseVersion: created.version, idempotencyKey: "a-1" });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.quorum?.met, 1);
    assert.notEqual(first.body.approval.version, created.version);
    // The vote response and a fresh read agree on the new version.
    const read = await readApproval(server, bob, created.id);
    assert.equal(read.body.approval.version, first.body.approval.version);

    const stale = await decide(server, bob, created.id, { baseVersion: created.version, idempotencyKey: "b-1" });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.error?.code, "approval_changed");
    assert.equal(server.repo.approvalVotes(created.id).length, 1);
    assert.equal(server.repo.approvalById(created.id)?.status, "pending");

    const retried = await decide(server, bob, created.id, {
      baseVersion: first.body.approval.version,
      idempotencyKey: "b-1",
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.approval.status, "approved");
    assert.equal(server.repo.approvalVotes(created.id).length, 2);
  } finally {
    await server.close();
  }
});

test("same-key replays stay idempotent even though the version changed", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice } = await workspaceWithApprovers(server);

    // Single-approver path: the retry of the successful decision is a replay,
    // not a stale precondition.
    const single = await createApprovalOrFail(server, owner, workspace.id);
    const applied = await decide(server, owner, single.id, { baseVersion: single.version, idempotencyKey: "s-1" });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const replay = await decide(server, owner, single.id, { baseVersion: single.version, idempotencyKey: "s-1" });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.idempotent, true);
    assert.equal(auditCount(server, workspace.id, single.id), 1);

    // Quorum vote path: the voter's own recorded vote replays as 202 even
    // though the ledger (and therefore the version) moved.
    const quorum = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 2 } });
    const vote = await decide(server, alice, quorum.id, { baseVersion: quorum.version, idempotencyKey: "q-1" });
    assert.equal(vote.status, 202, JSON.stringify(vote.body));
    const voteReplay = await decide(server, alice, quorum.id, {
      baseVersion: quorum.version,
      idempotencyKey: "q-1",
    });
    assert.equal(voteReplay.status, 202, JSON.stringify(voteReplay.body));
    assert.equal(voteReplay.body.idempotent, true);
    assert.equal(server.repo.approvalVotes(quorum.id).length, 1);
  } finally {
    await server.close();
  }
});

test("an old baseVersion with a NEW idempotency key by the same approver is 409", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 3 } });

    const first = await decide(server, alice, created.id, { baseVersion: created.version, idempotencyKey: "k-1" });
    assert.equal(first.status, 202, JSON.stringify(first.body));

    const second = await decide(server, alice, created.id, { baseVersion: created.version, idempotencyKey: "k-2" });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error?.code, "approval_changed");
    assert.equal(server.repo.approvalVotes(created.id).length, 1);
  } finally {
    await server.close();
  }
});

/**
 * A verifier that holds both concurrent requests at the step-up gate until
 * both have arrived, making the decide race deterministic instead of hoping
 * the event loop interleaves two fetches.
 */
function barrierVerifier(expected: number): StepUpVerifier {
  let arrivals: Array<() => void> = [];
  return async () => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      timer.unref?.();
      arrivals.push(() => {
        clearTimeout(timer);
        resolve();
      });
      if (arrivals.length === expected) {
        const release = arrivals;
        arrivals = [];
        for (const done of release) done();
      }
    });
    return true;
  };
}

test("two concurrent decides with the same baseVersion: exactly one wins, one decision/audit", async () => {
  const server = await startTestServer({}, { stepUpVerifier: barrierVerifier(2) });
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const created = await createApprovalOrFail(server, owner, workspace.id, {
      stepUp: { required: true, methods: ["totp"] },
    });
    const proof = { stepUp: { method: "totp", proof: "12345678" } };

    const [left, right] = await Promise.all([
      decide(server, alice, created.id, { baseVersion: created.version, idempotencyKey: "race-a", ...proof }),
      decide(server, bob, created.id, { baseVersion: created.version, idempotencyKey: "race-b", ...proof }),
    ]);

    const statuses = [left.status, right.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], JSON.stringify([left.body, right.body]));
    const winner = left.status === 200 ? left : right;
    const loser = left.status === 409 ? left : right;
    assert.equal(loser.body.error?.code, "approval_changed");
    assert.equal(loser.body.approval?.status, "approved");

    const row = server.repo.approvalById(created.id);
    assert.equal(row?.status, "approved");
    assert.equal(row?.decisionIdempotencyKey, winner.body.approval.decision?.idempotencyKey);
    assert.equal(auditCount(server, workspace.id, created.id), 1);
    assert.equal(server.repo.approvalVotes(created.id).length, 0);
  } finally {
    await server.close();
  }
});

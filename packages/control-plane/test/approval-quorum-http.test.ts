/**
 * End-to-end HTTP contract for control-plane approval quorum, S2 approver
 * tickets and the step-up gate.
 *
 * Every case here drives the real app (real router, real guards, real SQLite,
 * real Ed25519 keys) over a booted ephemeral HTTP server, so the wire contract
 * — status codes, response shape and the exact `details.reason` a refused vote
 * carries — is what is asserted, not an internal function's return value.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-quorum-http.test.ts
 */
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { loadConfig, type ApprovalApproverKey } from "../src/config.ts";
import { s2ActionHash, type S2ApprovalTicket } from "../src/approvals/ticket.ts";
import type { StepUpVerifier } from "../src/approvals/service.ts";
import { api, cookieHeader, startTestServer, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  addMemberOrFail,
  createWorkspace,
  loginUser,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(INPUT));

interface QuorumShape {
  m: number;
  n: number;
  met: number;
  approvers: string[];
  satisfied: boolean;
}

interface VoteShape {
  approverId: string;
  decision: "approve" | "deny";
  approverKeyFingerprint: string | null;
  ticketNonce: string | null;
  ticketVersion: string | null;
}

interface ApprovalShape {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  status: string;
  canonicalStatus: string;
  riskLevel: string;
  quorum: QuorumShape | null;
  decision: { outcome: string; decidedBy: string; signature: string | null } | null;
}

interface ErrorBody {
  error?: { code: string; message?: string; details?: Record<string, unknown> };
}

interface Keypair {
  approverId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
}

function keypairFor(approverId: string): Keypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const der = createPublicKey(publicKey).export({ type: "spki", format: "der" });
  return {
    approverId,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    fingerprint: sha256Hex(Buffer.from(der)),
  };
}

function registration(key: Keypair): ApprovalApproverKey {
  return { approverId: key.approverId, publicKeyPem: key.publicKeyPem };
}

interface MintOptions {
  key: Keypair;
  tool?: string;
  input?: unknown;
  approvalId?: string;
  nonce?: string;
  ttlSeconds?: number;
  now?: Date;
  /** Sign with another key while keeping the claimed identity. */
  signWith?: Keypair;
}

function mintTicket(opts: MintOptions): S2ApprovalTicket {
  const now = opts.now ?? new Date();
  const tool = opts.tool ?? "shell";
  const input = opts.input ?? INPUT;
  const unsigned = {
    ticketVersion: "lokahi.s2.v1" as const,
    nonce: opts.nonce ?? randomBytes(16).toString("hex"),
    tool,
    actionHash: s2ActionHash(tool, input),
    approverId: opts.key.approverId,
    approverKeyFingerprint: opts.key.fingerprint,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (opts.ttlSeconds ?? 300) * 1000).toISOString(),
    signature_algorithm: "RFC8785-Ed25519" as const,
    alg: "ed25519",
    ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
  };
  const signer = opts.signWith ?? opts.key;
  const signature = cryptoSign(null, Buffer.from(canonicalizeJcs(unsigned), "utf8"), signer.privateKeyPem).toString(
    "base64",
  );
  return { ...unsigned, signature: `ed25519:${signature}` };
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

/** Owner plus three real approver members, each with their own session and key. */
async function workspaceWithApprovers(server: TestServer) {
  const stamp = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const ownerEmail = `http-owner-${stamp}@example.test`;
  const owner = await registerUser(server, ownerEmail);
  const workspace = await createWorkspace(server, owner, "HTTP Quorum WS");
  const sessions: Record<"alice" | "bob" | "carol", AuthSession> = {} as never;
  for (const name of ["alice", "bob", "carol"] as const) {
    const email = `http-${name}-${stamp}@example.test`;
    await registerUser(server, email);
    await addMemberOrFail(server, owner, workspace.id, email, "approver");
    sessions[name] = await login(server, email);
  }
  return {
    owner,
    workspace,
    ...sessions,
    aliceKey: keypairFor(sessions.alice.user.id),
    bobKey: keypairFor(sessions.bob.user.id),
    carolKey: keypairFor(sessions.carol.user.id),
  };
}

interface CreateOptions {
  quorum?: unknown;
  riskLevel?: string;
  stepUp?: unknown;
  tool?: string;
  action?: string;
  input?: unknown;
}

function createApproval(server: TestServer, session: AuthSession, workspaceId: string, opts: CreateOptions = {}) {
  return api<{ approval: ApprovalShape } & ErrorBody>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: {
      workspaceId,
      tool: opts.tool ?? "shell",
      action: opts.action ?? "deploy",
      target: "prod",
      input: opts.input ?? INPUT,
      hostDigest: HOST_DIGEST,
      riskLevel: opts.riskLevel ?? "low",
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

function vote(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  decision: "approve" | "deny",
  extra: Record<string, unknown> = {},
) {
  return api<{ approval: ApprovalShape; quorum?: QuorumShape; idempotent?: boolean; applied?: unknown } & ErrorBody>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    { cookie: session.cookie, csrf: session.csrfToken, body: { decision, reason: "test", ...extra } },
  );
}

function readApproval(server: TestServer, session: AuthSession, approvalId: string) {
  return api<{ approval: ApprovalShape } & ErrorBody>(server.baseUrl, "GET", `/api/v1/approvals/${approvalId}`, {
    cookie: session.cookie,
  });
}

async function stepUp(server: TestServer, session: AuthSession, password = TEST_PASSWORD) {
  return api<{ stepUp: { active: boolean; method: string | null } } & ErrorBody>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/step-up",
    { cookie: session.cookie, csrf: session.csrfToken, body: { password } },
  );
}

test("creating a quorum approval returns the full quorum contract over HTTP", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const created = await createApproval(server, owner, workspace.id, { quorum: "2-of-3" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const approval = created.body.approval;
    assert.equal(approval.status, "pending");
    assert.equal(approval.canonicalStatus, "pending");
    assert.deepEqual(approval.quorum, { m: 2, n: 3, met: 0, approvers: [], satisfied: false });
    assert.equal(approval.decision, null);

    // The record read and the list filter report the same derived progress.
    const read = await readApproval(server, owner, approval.id);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.approval.quorum, approval.quorum);
    const pending = await api<{ approvals: ApprovalShape[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${workspace.id}&status=pending`,
      { cookie: owner.cookie },
    );
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    assert.ok(pending.body.approvals.some((row) => row.id === approval.id));
  } finally {
    await server.close();
  }
});

test("a 2-of-3 quorum stays pending at one vote and completes at two distinct approvers", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const approval = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 3 } });

    const first = await vote(server, alice, approval.id, "approve", { idempotencyKey: "http-a1" });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.approval.status, "pending");
    assert.equal(first.body.approval.canonicalStatus, "pending");
    assert.equal(first.body.quorum?.met, 1);
    assert.deepEqual(first.body.quorum?.approvers, [alice.user.id]);
    assert.equal(first.body.quorum?.satisfied, false);
    assert.equal(first.body.idempotent, false);
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");

    const second = await vote(server, bob, approval.id, "approve", { idempotencyKey: "http-b1" });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.approval.status, "approved");
    assert.equal(second.body.approval.canonicalStatus, "approved");
    assert.equal(second.body.approval.quorum?.met, 2);
    assert.equal(second.body.approval.quorum?.satisfied, true);
    assert.equal(second.body.approval.decision?.outcome, "approve");
    assert.equal(second.body.approval.decision?.decidedBy, bob.user.id);
    assert.match(second.body.approval.decision?.signature ?? "", /^ed25519:/);

    const votes = server.repo.approvalVotes(approval.id);
    assert.deepEqual(votes.map((row) => row.approverId).sort(), [alice.user.id, bob.user.id].sort());
    assert.equal(new Set(votes.map((row) => row.approverId)).size, 2);
    assert.ok(votes.every((row) => row.decision === "approve"));
  } finally {
    await server.close();
  }
});

test("a duplicate approver is refused 409, and an idempotent replay never advances the count", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const approval = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 2 } });

    const first = await vote(server, alice, approval.id, "approve", { idempotencyKey: "dup-a" });
    assert.equal(first.status, 202, JSON.stringify(first.body));

    const duplicate = await vote(server, alice, approval.id, "approve", { idempotencyKey: "dup-a-different-key" });
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.error?.code, "conflict");
    assert.equal(server.repo.approvalVotes(approval.id).length, 1);

    const replay = await vote(server, alice, approval.id, "approve", { idempotencyKey: "dup-a" });
    assert.equal(replay.status, 202, JSON.stringify(replay.body));
    assert.equal(replay.body.idempotent, true);
    assert.equal(replay.body.quorum?.met, 1);
    assert.equal(server.repo.approvalVotes(approval.id).length, 1);
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");

    const completing = await vote(server, bob, approval.id, "approve", { idempotencyKey: "dup-b" });
    assert.equal(completing.status, 200, JSON.stringify(completing.body));
    assert.equal(completing.body.approval.status, "approved");

    // The documented contract: replaying a recorded vote's idempotency key is
    // idempotent even after another approver completed the quorum. It must not
    // 409 and must not change the record or the vote ledger.
    const replayAfterCompletion = await vote(server, alice, approval.id, "approve", { idempotencyKey: "dup-a" });
    assert.equal(replayAfterCompletion.status, 200, JSON.stringify(replayAfterCompletion.body));
    assert.equal(replayAfterCompletion.body.idempotent, true);
    assert.equal(replayAfterCompletion.body.approval.status, "approved");
    assert.equal(server.repo.approvalVotes(approval.id).length, 2);
  } finally {
    await server.close();
  }
});

test("deny wins immediately with a distinct approver and stays terminal", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob, carol } = await workspaceWithApprovers(server);
    const approval = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 3, n: 3 } });

    assert.equal((await vote(server, alice, approval.id, "approve", { idempotencyKey: "deny-a" })).status, 202);
    const denied = await vote(server, bob, approval.id, "deny", { idempotencyKey: "deny-b", reason: "not now" });
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(denied.body.approval.status, "refused");
    assert.equal(denied.body.approval.canonicalStatus, "denied");
    assert.equal(denied.body.approval.quorum?.met, 1);
    assert.equal(denied.body.approval.quorum?.satisfied, false);

    // Deny is final: a third approver cannot approve it afterwards.
    const late = await vote(server, carol, approval.id, "approve", { idempotencyKey: "deny-c" });
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.error?.code, "conflict");
    assert.equal(server.repo.approvalById(approval.id)?.status, "refused");
    assert.equal(server.repo.approvalVotes(approval.id).length, 2);
  } finally {
    await server.close();
  }
});

test("malformed quorum is rejected 400 at intake and creates nothing", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace } = await workspaceWithApprovers(server);
    const before = server.repo.listApprovals(workspace.id, {}).length;
    const malformed: unknown[] = [
      { m: 0, n: 2 },
      { m: 3, n: 2 },
      { m: 2, n: 2.5 },
      { m: "2", n: 3 },
      { m: 2 },
      { n: 3 },
      {},
      "2-of",
      "0-of-3",
      "3-of-2",
      ["2", "3"],
      7,
    ];
    for (const quorum of malformed) {
      const response = await createApproval(server, owner, workspace.id, { quorum });
      assert.equal(response.status, 400, `quorum ${JSON.stringify(quorum)} -> ${JSON.stringify(response.body)}`);
      assert.equal(response.body.error?.code, "invalid_request");
    }
    assert.equal(server.repo.listApprovals(workspace.id, {}).length, before);
  } finally {
    await server.close();
  }
});

test("an env-configured approver ring accepts signed S2 tickets end-to-end", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob, aliceKey, bobKey } = await workspaceWithApprovers(server);
    // Configure the ring exactly as an operator would, through the env parser.
    const envRing = JSON.stringify([registration(aliceKey), registration(bobKey)]);
    const parsed = loadConfig({
      DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef",
      DIRGHA_APPROVAL_APPROVER_RING: envRing,
    } as NodeJS.ProcessEnv).approvalApproverRing;
    assert.equal(parsed?.length, 2);
    server.config.approvalApproverRing = parsed;

    const approval = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 3 } });
    const aliceTicket = mintTicket({ key: aliceKey, approvalId: approval.id });
    const first = await vote(server, alice, approval.id, "approve", {
      ticket: aliceTicket,
      idempotencyKey: "ring-a",
    });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.quorum?.met, 1);

    const bobTicket = mintTicket({ key: bobKey, approvalId: approval.id });
    const second = await vote(server, bob, approval.id, "approve", {
      ticket: bobTicket,
      idempotencyKey: "ring-b",
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.approval.status, "approved");
    assert.equal(second.body.approval.quorum?.met, 2);

    const votes = server.repo.approvalVotes(approval.id) as unknown as VoteShape[];
    assert.deepEqual(
      votes.map((row) => [row.approverId, row.approverKeyFingerprint, row.ticketNonce, row.ticketVersion]),
      [
        [alice.user.id, aliceKey.fingerprint, aliceTicket.nonce, "lokahi.s2.v1"],
        [bob.user.id, bobKey.fingerprint, bobTicket.nonce, "lokahi.s2.v1"],
      ],
    );
  } finally {
    await server.close();
  }
});

test("refused ring votes are 403 with an exact reason, record nothing and leave the record usable", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey, bob, bobKey, carol, carolKey } = await workspaceWithApprovers(server);
    server.config.approvalApproverRing = [registration(aliceKey), registration(bobKey)];
    const approval = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 2 } });

    // Each case names the voter: a ticket must match the identity casting the
    // vote, and that identity must be a registered ring approver.
    const cases: Array<{ label: string; voter?: AuthSession; ticket?: S2ApprovalTicket | null; reason: string }> = [
      { label: "missing ticket", ticket: null, reason: "ticket_missing" },
      { label: "unknown approver", voter: carol, ticket: mintTicket({ key: carolKey }), reason: "ticket_approver_not_registered" },
      {
        label: "bad signature",
        ticket: mintTicket({ key: aliceKey, signWith: bobKey }),
        reason: "ticket_signature_invalid",
      },
      {
        label: "wrong action binding",
        ticket: mintTicket({ key: aliceKey, input: { command: "rm", target: "prod" } }),
        reason: "ticket_action_mismatch",
      },
      {
        label: "another approver's ticket",
        ticket: mintTicket({ key: bobKey }),
        reason: "ticket_approver_mismatch",
      },
      {
        label: "ticket bound to another approval",
        ticket: mintTicket({ key: aliceKey, approvalId: "apr_somebody_else" }),
        reason: "ticket_approval_mismatch",
      },
      {
        label: "expired ticket",
        ticket: mintTicket({ key: aliceKey, now: new Date(Date.now() - 3_600_000), ttlSeconds: 60 }),
        reason: "ticket_expired",
      },
    ];

    for (const entry of cases) {
      const response = await vote(server, entry.voter ?? alice, approval.id, "approve", { ticket: entry.ticket });
      assert.equal(response.status, 403, `${entry.label}: ${JSON.stringify(response.body)}`);
      assert.equal(response.body.error?.code, "vote_ticket_rejected");
      assert.equal(response.body.error?.details?.reason, entry.reason, entry.label);
      assert.equal(server.repo.approvalVotes(approval.id).length, 0, entry.label);
      assert.equal(server.repo.approvalById(approval.id)?.status, "pending", entry.label);
    }

    // Fail closed, not fail broken: a valid ticket still works afterwards.
    const accepted = await vote(server, alice, approval.id, "approve", { ticket: mintTicket({ key: aliceKey }) });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.quorum?.met, 1);
  } finally {
    await server.close();
  }
});

test("a ticket nonce is a durable one-use ledger: replaying it on another approval is 403 ticket_replayed", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await workspaceWithApprovers(server);
    server.config.approvalApproverRing = [registration(aliceKey)];
    const first = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 2 } });
    const second = await createApprovalOrFail(server, owner, workspace.id, { quorum: { m: 2, n: 2 } });

    const ticket = mintTicket({ key: aliceKey });
    assert.equal((await vote(server, alice, first.id, "approve", { ticket })).status, 202);
    const replayed = await vote(server, alice, second.id, "approve", { ticket });
    assert.equal(replayed.status, 403, JSON.stringify(replayed.body));
    assert.equal(replayed.body.error?.code, "vote_ticket_rejected");
    assert.equal(replayed.body.error?.details?.reason, "ticket_replayed");
    assert.equal(server.repo.approvalVotes(second.id).length, 0);
  } finally {
    await server.close();
  }
});

test("high-risk approvals need a fresh session step-up to approve, and deny is never blocked", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const approval = await createApprovalOrFail(server, owner, workspace.id, {
      quorum: { m: 2, n: 2 },
      riskLevel: "high",
    });

    const blocked = await vote(server, alice, approval.id, "approve");
    assert.equal(blocked.status, 403, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error?.code, "step_up_required");
    assert.equal(blocked.body.error?.details?.reason, "missing");
    assert.equal(blocked.body.error?.details?.matchedOn, "risk_level");
    assert.equal(blocked.body.error?.details?.approvalId, approval.id);
    assert.equal(server.repo.approvalVotes(approval.id).length, 0);
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");

    const stepped = await stepUp(server, alice);
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    assert.equal(stepped.body.stepUp.active, true);

    const accepted = await vote(server, alice, approval.id, "approve", { idempotencyKey: "high-a" });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.quorum?.met, 1);

    // Deny is a refusal, so it needs no step-up and closes the record.
    const denied = await vote(server, bob, approval.id, "deny", { idempotencyKey: "high-b" });
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(denied.body.approval.canonicalStatus, "denied");
  } finally {
    await server.close();
  }
});

test("an injected step-up verifier is additive: proof must bind the decider and the session is still required", async () => {
  const verifier: StepUpVerifier = ({ proof, deciderId }) => proof.proof === `opaque-ticket-${deciderId}`;
  const server = await startTestServer({}, { stepUpVerifier: verifier });
  try {
    const { owner, workspace, alice, bob } = await workspaceWithApprovers(server);
    const approval = await createApprovalOrFail(server, owner, workspace.id, {
      quorum: { m: 2, n: 2 },
      riskLevel: "high",
      stepUp: { methods: ["totp"] },
    });

    const noProof = await vote(server, alice, approval.id, "approve");
    assert.equal(noProof.status, 403, JSON.stringify(noProof.body));
    assert.equal(noProof.body.error?.code, "step_up_required");
    assert.equal(noProof.body.error?.details?.reason, "missing");

    await stepUp(server, alice);
    const missingProof = await vote(server, alice, approval.id, "approve");
    assert.equal(missingProof.status, 403, JSON.stringify(missingProof.body));
    assert.equal(missingProof.body.error?.details?.reason, "proof_required");

    const wrongMethod = await vote(server, alice, approval.id, "approve", {
      stepUp: { method: "password", proof: `opaque-ticket-${alice.user.id}` },
    });
    assert.equal(wrongMethod.status, 403, JSON.stringify(wrongMethod.body));
    assert.equal(wrongMethod.body.error?.details?.reason, "proof_method_not_allowed");

    const rejected = await vote(server, alice, approval.id, "approve", {
      stepUp: { method: "totp", proof: "not-the-ticket" },
    });
    assert.equal(rejected.status, 403, JSON.stringify(rejected.body));
    assert.equal(rejected.body.error?.details?.reason, "verifier_rejected");

    const accepted = await vote(server, alice, approval.id, "approve", {
      stepUp: { method: "totp", proof: `opaque-ticket-${alice.user.id}` },
      idempotencyKey: "verifier-a",
    });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    assert.equal(accepted.body.quorum?.met, 1);

    // Bob cannot reuse Alice's proof even though his own session stepped up.
    await stepUp(server, bob);
    const borrowed = await vote(server, bob, approval.id, "approve", {
      stepUp: { method: "totp", proof: `opaque-ticket-${alice.user.id}` },
    });
    assert.equal(borrowed.status, 403, JSON.stringify(borrowed.body));
    assert.equal(borrowed.body.error?.details?.reason, "verifier_rejected");

    const completed = await vote(server, bob, approval.id, "approve", {
      stepUp: { method: "totp", proof: `opaque-ticket-${bob.user.id}` },
      idempotencyKey: "verifier-b",
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.approval.status, "approved");
    assert.equal(completed.body.approval.quorum?.met, 2);
  } finally {
    await server.close();
  }
});

test("votes, quorum progress and the consumed ticket nonce survive a real server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-quorum-http-restart-"));
  const dbPath = join(dir, "restart.sqlite");
  const first = await startTestServer({ dbPath });
  let approvalId = "";
  let aliceId = "";
  let aliceTicket: S2ApprovalTicket | null = null;
  let ownerSession: AuthSession | null = null;
  let aliceSession: AuthSession | null = null;
  let bobSession: AuthSession | null = null;
  let bobKey: Keypair | null = null;
  let aliceKey: Keypair | null = null;
  let workspaceId = "";
  try {
    const fixture = await workspaceWithApprovers(first);
    first.config.approvalApproverRing = [registration(fixture.aliceKey), registration(fixture.bobKey)];
    const approval = await createApprovalOrFail(first, fixture.owner, fixture.workspace.id, {
      quorum: { m: 2, n: 2 },
    });
    approvalId = approval.id;
    workspaceId = fixture.workspace.id;
    aliceId = fixture.alice.user.id;
    ownerSession = fixture.owner;
    aliceSession = fixture.alice;
    bobSession = fixture.bob;
    bobKey = fixture.bobKey;
    aliceKey = fixture.aliceKey;
    aliceTicket = mintTicket({ key: fixture.aliceKey });
    const voteResult = await vote(first, fixture.alice, approval.id, "approve", { ticket: aliceTicket });
    assert.equal(voteResult.status, 202, JSON.stringify(voteResult.body));
  } finally {
    await first.close();
  }

  assert.ok(ownerSession && aliceSession && bobSession && bobKey && aliceKey && aliceTicket);
  const ring = [registration(aliceKey), registration(bobKey)];
  const second = await startTestServer({ dbPath, approvalApproverRing: ring });
  try {
    // Progress is read back from SQLite, not from memory.
    const persisted = second.repo.approvalVotes(approvalId);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]?.approverId, aliceId);
    assert.equal(persisted[0]?.ticketNonce, aliceTicket.nonce);

    const read = await readApproval(second, ownerSession, approvalId);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.approval.status, "pending");
    assert.equal(read.body.approval.quorum?.met, 1);
    assert.deepEqual(read.body.approval.quorum?.approvers, [aliceId]);

    // The consumed nonce survives the restart: Alice's ticket cannot be cast
    // again by Alice on another record either (durable one-use ledger).
    const other = await createApprovalOrFail(second, ownerSession, workspaceId, { quorum: { m: 2, n: 2 } });
    const replayed = await vote(second, aliceSession, other.id, "approve", { ticket: aliceTicket });
    assert.equal(replayed.status, 403, JSON.stringify(replayed.body));
    assert.equal(replayed.body.error?.code, "vote_ticket_rejected");
    assert.equal(replayed.body.error?.details?.reason, "ticket_replayed");
    assert.equal(second.repo.approvalVotes(other.id).length, 0);

    // Completion is computed from disk by the second distinct approver.
    const completed = await vote(second, bobSession, approvalId, "approve", {
      ticket: mintTicket({ key: bobKey }),
      idempotencyKey: "restart-b",
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.approval.status, "approved");
    assert.equal(completed.body.approval.quorum?.met, 2);
    assert.equal(second.repo.approvalVotes(approvalId).length, 2);

    const after = await readApproval(second, ownerSession, approvalId);
    assert.equal(after.body.approval.status, "approved");
    assert.equal(after.body.approval.canonicalStatus, "approved");
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

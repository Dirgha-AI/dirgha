/**
 * Approver-ticket verification for control-plane quorum votes.
 *
 * When `DIRGHA_APPROVAL_APPROVER_RING` (or `approvalApproverRing`) is
 * configured, every approve vote on an m-of-n approval must carry an S2
 * `lokahi.s2.v1` ticket signed by the voting approver's registered Ed25519
 * key. Missing, unsigned, malformed, expired, mismatched, unregistered,
 * wrong-key and replayed tickets are refused; deny stays terminal without a
 * ticket. No ring keeps the historic server-signed vote path.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-quorum-ticket.test.ts
 */
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { loadConfig, type ApprovalApproverKey } from "../src/config.ts";
import { s2ActionHash, type S2ApprovalTicket } from "../src/approvals/ticket.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(INPUT));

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
  /** Override the signing key without changing the claimed identity. */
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
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    signer.privateKeyPem,
  ).toString("base64");
  return { ...unsigned, signature: `ed25519:${signature}` };
}

interface ApprovalShape {
  id: string;
  status: string;
  quorum: { m: number; n: number; met: number; approvers: string[]; satisfied: boolean } | null;
}

interface ErrorBody {
  error?: { code: string; message?: string; details?: { reason?: string } };
}

async function makeApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  quorum: unknown,
  riskLevel = "low",
): Promise<ApprovalShape> {
  const res = await api<{ approval: ApprovalShape }>(server.baseUrl, "POST", "/api/v1/approvals", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: {
      workspaceId,
      tool: "shell",
      action: "deploy",
      target: "prod",
      input: INPUT,
      hostDigest: HOST_DIGEST,
      riskLevel,
      ttlSeconds: 600,
      quorum,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.approval;
}

function vote(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  decision: "approve" | "deny",
  ticket?: S2ApprovalTicket | null,
  idempotencyKey?: string,
) {
  return api<{ approval: ApprovalShape; quorum?: { met: number } } & ErrorBody>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        decision,
        reason: "test",
        ...(ticket ? { ticket } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    },
  );
}

async function login(server: TestServer, email: string): Promise<AuthSession> {
  const res = await api<{ user: AuthSession["user"]; csrfToken: string; expiresAt: string }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/login",
    { body: { email, password: TEST_PASSWORD } },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const cookie = res.setCookie.map((c) => c.split(";")[0]).join("; ");
  return { ...res.body, cookie };
}

/** Two approver accounts plus the workspace owner who requests the approval. */
async function twoApprovers(server: TestServer) {
  const owner = await registerUser(server, `qt-owner-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`);
  const workspace = await createWorkspace(server, owner, "Ticket Quorum WS");
  const aliceEmail = `qt-alice-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`;
  const bobEmail = `qt-bob-${Date.now()}-${randomBytes(4).toString("hex")}@example.test`;
  const alice = await registerUser(server, aliceEmail);
  const bob = await registerUser(server, bobEmail);
  await addMemberOrFail(server, owner, workspace.id, aliceEmail, "approver");
  await addMemberOrFail(server, owner, workspace.id, bobEmail, "approver");
  const aliceSession = await login(server, aliceEmail);
  const bobSession = await login(server, bobEmail);
  return {
    owner,
    workspace,
    alice: aliceSession,
    bob: bobSession,
    aliceKey: keypairFor(aliceSession.user.id),
    bobKey: keypairFor(bobSession.user.id),
  };
}

/** Ring ids are the real user ids, so tickets can only be cast by their owner. */
function configureRing(server: TestServer, ...keys: Keypair[]): void {
  server.config.approvalApproverRing = keys.map(registration);
}

test("a signed ticket is accepted and m distinct approvers complete the quorum", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob, aliceKey, bobKey } = await twoApprovers(server);
    configureRing(server, aliceKey, bobKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 3 });

    const first = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.approval.status, "pending");
    assert.equal(first.body.quorum?.met, 1);

    const second = await vote(server, bob, approval.id, "approve", mintTicket({ key: bobKey }));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.approval.status, "approved");
    assert.equal(second.body.approval.quorum?.met, 2);

    const votes = server.repo.approvalVotes(approval.id);
    assert.equal(votes.length, 2);
    for (const row of votes) {
      assert.match(row.approverKeyFingerprint ?? "", /^[0-9a-f]{64}$/);
      assert.match(row.ticketNonce ?? "", /^[0-9a-f]{32}$/);
      assert.equal(row.ticketVersion, "lokahi.s2.v1");
      assert.match(row.ticketJson ?? "", /"signature":"ed25519:/);
    }
  } finally {
    await server.close();
  }
});

test("an unsigned vote is refused when a ring is configured", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const refused = await vote(server, alice, approval.id, "approve");
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "vote_ticket_rejected");
    assert.equal(refused.body.error?.details?.reason, "ticket_missing");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
    assert.equal(server.repo.approvalVotes(approval.id).length, 0);
  } finally {
    await server.close();
  }
});

test("a bad signature is refused even with the right claimed identity", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey, bobKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    // Claims Alice's id and fingerprint, signed by Bob's key.
    const forged = mintTicket({ key: aliceKey, signWith: bobKey });
    const refused = await vote(server, alice, approval.id, "approve", forged);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_signature_invalid");
    assert.equal(server.repo.approvalVotes(approval.id).length, 0);
  } finally {
    await server.close();
  }
});

test("an unknown approver key id is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey, bobKey } = await twoApprovers(server);
    // Alice is not registered in the ring.
    configureRing(server, bobKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const refused = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_approver_not_registered");
  } finally {
    await server.close();
  }
});

test("a key that is not the registered key for the id is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey, bobKey } = await twoApprovers(server);
    // Alice's id is registered with Bob's public key.
    server.config.approvalApproverRing = [{ approverId: aliceKey.approverId, publicKeyPem: bobKey.publicKeyPem }];
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const refused = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_key_not_in_ring");
  } finally {
    await server.close();
  }
});

test("a ticket for another action is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const otherAction = mintTicket({ key: aliceKey, input: { command: "delete", target: "prod" } });
    const refused = await vote(server, alice, approval.id, "approve", otherAction);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_action_mismatch");
  } finally {
    await server.close();
  }
});

test("a ticket bound to another approval id is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const wrongRecord = mintTicket({ key: aliceKey, approvalId: "apr_not_this_one" });
    const refused = await vote(server, alice, approval.id, "approve", wrongRecord);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_approval_mismatch");
  } finally {
    await server.close();
  }
});

test("a ticket belonging to another approver is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey, bobKey } = await twoApprovers(server);
    configureRing(server, aliceKey, bobKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const refused = await vote(server, alice, approval.id, "approve", mintTicket({ key: bobKey }));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_approver_mismatch");
  } finally {
    await server.close();
  }
});

test("a replayed ticket cannot count in a second approval", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const first = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });
    const second = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const ticket = mintTicket({ key: aliceKey });
    const accepted = await vote(server, alice, first.id, "approve", ticket);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));

    const replayed = await vote(server, alice, second.id, "approve", ticket);
    assert.equal(replayed.status, 403, JSON.stringify(replayed.body));
    assert.equal(replayed.body.error?.code, "vote_ticket_rejected");
    assert.equal(replayed.body.error?.details?.reason, "ticket_replayed");
    assert.equal(server.repo.approvalVotes(second.id).length, 0);
  } finally {
    await server.close();
  }
});

test("an expired ticket is refused", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const expired = mintTicket({
      key: aliceKey,
      now: new Date(Date.now() - 3_600_000),
      ttlSeconds: 60,
    });
    const refused = await vote(server, alice, approval.id, "approve", expired);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_expired");
  } finally {
    await server.close();
  }
});

test("a malformed ticket is refused with a stable reason", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const malformed = await vote(server, alice, approval.id, "approve", {
      ticketVersion: "lokahi.s2.v1",
    } as S2ApprovalTicket);
    assert.equal(malformed.status, 403, JSON.stringify(malformed.body));
    assert.equal(malformed.body.error?.details?.reason, "ticket_malformed");

    const unsigned = mintTicket({ key: aliceKey });
    delete (unsigned as Partial<S2ApprovalTicket>).signature;
    const refused = await vote(server, alice, approval.id, "approve", unsigned);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.details?.reason, "ticket_malformed");
  } finally {
    await server.close();
  }
});

test("deny wins without a ticket even when the ring is configured", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, bob, aliceKey, bobKey } = await twoApprovers(server);
    configureRing(server, aliceKey, bobKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 3, n: 3 });

    const approved = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(approved.status, 202, JSON.stringify(approved.body));
    const denied = await vote(server, bob, approval.id, "deny");
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.notEqual(denied.body.approval.status, "pending");
    assert.notEqual(denied.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("step-up is still enforced per vote with a ring configured", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice, aliceKey } = await twoApprovers(server);
    configureRing(server, aliceKey);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 }, "high");

    const refused = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "step_up_required");

    const stepped = await api(server.baseUrl, "POST", "/api/v1/auth/step-up", {
      cookie: alice.cookie,
      csrf: alice.csrfToken,
      body: { password: TEST_PASSWORD },
    });
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    const accepted = await vote(server, alice, approval.id, "approve", mintTicket({ key: aliceKey }));
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  } finally {
    await server.close();
  }
});

test("without a ring the historic server-signed vote is unchanged", async () => {
  const server = await startTestServer();
  try {
    const { owner, workspace, alice } = await twoApprovers(server);
    const approval = await makeApproval(server, owner, workspace.id, { m: 2, n: 2 });

    const accepted = await vote(server, alice, approval.id, "approve");
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const [row] = server.repo.approvalVotes(approval.id);
    assert.equal(row?.approverKeyFingerprint, null);
    assert.equal(row?.ticketNonce, null);
    assert.equal(row?.ticketVersion, null);
    assert.match(row?.ticketJson ?? "", /"approvalId"/);
  } finally {
    await server.close();
  }
});

test("votes and ticket metadata survive a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-quorum-ticket-restart-"));
  const dbPath = join(dir, "restart.sqlite");
  const first = await startTestServer({ dbPath });
  const { owner, workspace, alice, bob, aliceKey, bobKey } = await twoApprovers(first);
  configureRing(first, aliceKey, bobKey);
  const approval = await makeApproval(first, owner, workspace.id, { m: 2, n: 2 });
  const ticket = mintTicket({ key: aliceKey });
  assert.equal((await vote(first, alice, approval.id, "approve", ticket)).status, 202);
  await first.close();

  const second = await startTestServer({ dbPath, approvalApproverRing: [registration(aliceKey), registration(bobKey)] });
  try {
    const persisted = second.repo.approvalVotes(approval.id);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]?.ticketNonce, ticket.nonce);
    assert.equal(persisted[0]?.approverKeyFingerprint, aliceKey.fingerprint);
    assert.equal(persisted[0]?.ticketVersion, "lokahi.s2.v1");

    // The consumed nonce is still a replay after restart, on another record.
    const other = await makeApproval(second, alice, workspace.id, { m: 2, n: 2 });
    const replayed = await vote(second, alice, other.id, "approve", ticket);
    assert.equal(replayed.status, 403, JSON.stringify(replayed.body));
    assert.equal(replayed.body.error?.details?.reason, "ticket_replayed");

    const completed = await vote(second, bob, approval.id, "approve", mintTicket({ key: bobKey }));
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.approval.status, "approved");
  } finally {
    await second.close();
  }
});

test("the approver ring env value is parsed and malformed values fail at boot", () => {
  const ring = [{ approverId: "approver-a", publicKeyPem: "-----BEGIN PUBLIC KEY-----\nAA==\n-----END PUBLIC KEY-----\n" }];
  const config = loadConfig({ DIRGHA_APPROVAL_APPROVER_RING: JSON.stringify(ring) } as NodeJS.ProcessEnv);
  assert.deepEqual(config.approvalApproverRing, ring);
  assert.deepEqual(loadConfig({} as NodeJS.ProcessEnv).approvalApproverRing, []);
  assert.throws(() => loadConfig({ DIRGHA_APPROVAL_APPROVER_RING: "{" } as NodeJS.ProcessEnv));
  assert.throws(() =>
    loadConfig({ DIRGHA_APPROVAL_APPROVER_RING: JSON.stringify([ring[0], ring[0]]) } as NodeJS.ProcessEnv),
  );
  assert.throws(() =>
    loadConfig({ DIRGHA_APPROVAL_APPROVER_RING: JSON.stringify([{ approverId: "x" }]) } as NodeJS.ProcessEnv),
  );
});

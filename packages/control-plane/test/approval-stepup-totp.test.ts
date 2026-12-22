/**
 * Built-in TOTP verification for control-plane approval step-up proofs.
 *
 * Before this change the default proof hook accepted any proof string of 8+
 * characters, so `{ method: "totp", proof: "not-a-code" }` satisfied a TOTP
 * step-up. These tests drive the real HTTP router against SQLite with Ed25519
 * decision signing and assert the whole contract: a genuine code approves and
 * persists only `method: "totp"` + a SHA-256 `proofDigest`; a wrong, expired,
 * replayed, unenrolled or unreadable-secret code is `403 step_up_required`
 * with a named reason and no decision, vote or audit row; non-TOTP methods and
 * an injected verifier keep their previous behaviour; quorum votes are covered.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-stepup-totp.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { totpCode } from "../src/auth/mfa.ts";
import { verifyApprovals, type StepUpVerifier } from "../src/approvals/service.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const ACTION_INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));
const SESSION_METHODS = ["totp"];

interface StepUpDto {
  verified: boolean;
  method: string | null;
  proofDigest: string | null;
}

interface VoteDto {
  approverId: string;
  decision: string;
  stepUpVerified: boolean | null;
}

interface ApprovalShape {
  id: string;
  status: string;
  quorum: { m: number; n: number; met: number; satisfied: boolean } | null;
  votes?: VoteDto[];
  decision?: { outcome: string; stepUp: StepUpDto | null; signature: string | null } | null;
}

interface ErrorBody {
  error?: { code: string; message?: string; details?: { reason?: string } };
}

interface DecideBody {
  approval: ApprovalShape;
  quorum?: { met: number };
  idempotent?: boolean;
  error?: { code: string; message?: string; details?: { reason?: string } };
}

async function makeApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  opts: {
    riskLevel?: string;
    stepUp?: { required: boolean; methods: string[] };
    quorum?: { m: number; n: number };
  } = {},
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
      riskLevel: opts.riskLevel ?? "low",
      ttlSeconds: 600,
      ...(opts.stepUp ? { stepUp: opts.stepUp } : {}),
      ...(opts.quorum ? { quorum: opts.quorum } : {}),
    },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

function decide(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  stepUp?: { method: string; proof: string },
  decision: "approve" | "deny" = "approve",
) {
  return api<DecideBody>(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { decision, reason: "test", ...(stepUp ? { stepUp } : {}) },
  });
}

async function passwordStepUp(server: TestServer, session: AuthSession): Promise<void> {
  const stepped = await api(server.baseUrl, "POST", "/api/v1/auth/step-up", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { password: TEST_PASSWORD },
  });
  assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
}

/** Enroll and activate TOTP; returns the sealed secret the authenticator holds. */
async function enrollTotp(server: TestServer, session: AuthSession): Promise<string> {
  const enrolled = await api<{ secret: string }>(server.baseUrl, "POST", "/api/v1/auth/mfa/enroll", {
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  const secret = enrolled.body.secret;
  const activated = await api(server.baseUrl, "POST", "/api/v1/auth/mfa/activate", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { code: totpCode(secret, Date.now()) },
  });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  return secret;
}

/** A code for the next step: activation spent the current one (high-water mark). */
function freshCode(secret: string): string {
  return totpCode(secret, Date.now() + 30_000);
}

function assertNoMutation(server: TestServer, approvalId: string, workspaceId: string): void {
  assert.equal(server.repo.approvalById(approvalId)?.status, "pending");
  assert.equal(server.repo.approvalVotes(approvalId).length, 0);
  assert.equal(server.repo.verifyApprovalAudit(workspaceId).count, 0);
}

/** Every text column that could leak the code, serialized for a substring check. */
function storedText(server: TestServer): string {
  const approvals = server.repo.db.prepare("SELECT * FROM approvals").all();
  const audits = server.repo.db.prepare("SELECT * FROM approval_audit").all();
  const votes = server.repo.db.prepare("SELECT * FROM approval_votes").all();
  return JSON.stringify([approvals, audits, votes]);
}

test("a valid TOTP code approves and persists only the method and proof digest", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-valid@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Valid WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const code = freshCode(secret);
    const allowed = await decide(server, session, approval.id, { method: "totp", proof: code });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.equal(allowed.body.approval.decision?.outcome, "approve");
    assert.equal(allowed.body.approval.decision?.stepUp?.verified, true);
    assert.equal(allowed.body.approval.decision?.stepUp?.method, "totp");
    // Only the digest of the code is stored, never the code.
    assert.equal(allowed.body.approval.decision?.stepUp?.proofDigest, sha256Hex(code));
    assert.match(allowed.body.approval.decision?.signature ?? "", /^ed25519:/);
    const stored = storedText(server);
    assert.equal(stored.includes(code), false, "the raw TOTP code must never be persisted");
    assert.equal(stored.includes(sha256Hex(code)), true);
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, 1);
    assert.equal(verifyApprovals(server.repo, workspace.id).valid, true);
  } finally {
    await server.close();
  }
});

test("a wrong TOTP code is refused with a reason and mutates nothing", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-wrong@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Wrong WS");
    await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const refused = await decide(server, session, approval.id, { method: "totp", proof: "000000" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "totp_code_invalid");
    assertNoMutation(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("a code outside the window is refused as expired", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-expired@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Expired WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    // Three steps old: outside the +/-1 step window the verifier accepts.
    const stale = totpCode(secret, Date.now() - 90_000);
    const refused = await decide(server, session, approval.id, { method: "totp", proof: stale });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "totp_code_invalid");
    assertNoMutation(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("a reused TOTP code is refused as a replay", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-replay@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Replay WS");
    const secret = await enrollTotp(server, session);
    const first = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });
    const second = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const code = freshCode(secret);
    const auditBefore = server.repo.verifyApprovalAudit(workspace.id).count;
    const allowed = await decide(server, session, first.id, { method: "totp", proof: code });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));

    const replayed = await decide(server, session, second.id, { method: "totp", proof: code });
    assert.equal(replayed.status, 403);
    assert.equal(replayed.body.error?.code, "step_up_required");
    assert.equal(replayed.body.error?.details?.reason, "totp_code_replayed");
    assert.equal(server.repo.approvalById(second.id)?.status, "pending");
    assert.equal(server.repo.approvalVotes(second.id).length, 0);
    // The replay writes no second audit entry: only the first decision's row exists.
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, auditBefore + 1);
  } finally {
    await server.close();
  }
});

test("a TOTP step-up is refused when the account has no TOTP enrolled", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-none@example.test");
    const workspace = await createWorkspace(server, session, "TOTP None WS");
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const refused = await decide(server, session, approval.id, { method: "totp", proof: "123456" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "totp_not_enrolled");
    assertNoMutation(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("a TOTP proof with the wrong shape is refused before any secret is read", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-shape@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Shape WS");
    await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    for (const proof of ["1234567", "12345", "abcdef", "12345a"]) {
      const refused = await decide(server, session, approval.id, { method: "totp", proof });
      assert.equal(refused.status, 403, `proof ${JSON.stringify(proof)}`);
      assert.equal(refused.body.error?.details?.reason, "totp_code_shape_invalid");
    }
    assertNoMutation(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("a TOTP step-up is refused when the master key cannot unwrap the secret", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-master@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Master WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const code = freshCode(secret);
    server.config.masterKey = "";
    const noKey = await decide(server, session, approval.id, { method: "totp", proof: code });
    assert.equal(noKey.status, 403);
    assert.equal(noKey.body.error?.code, "step_up_required");
    assert.equal(noKey.body.error?.details?.reason, "totp_master_key_missing");

    server.config.masterKey = "a-different-master-key-0123456789abcdef";
    const wrongKey = await decide(server, session, approval.id, { method: "totp", proof: code });
    assert.equal(wrongKey.status, 403);
    assert.equal(wrongKey.body.error?.details?.reason, "totp_secret_unreadable");
    assertNoMutation(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("a TOTP proof is refused when the record lists only another method", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-method@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Method WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: ["webauthn"] },
    });

    const refused = await decide(server, session, approval.id, { method: "totp", proof: freshCode(secret) });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "totp_method_not_allowed");
    assertNoMutation(server, approval.id, workspace.id);

    // The listed method keeps its historical presence/shape check.
    const allowed = await decide(server, session, approval.id, {
      method: "webauthn",
      proof: "assertion-1234",
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("a non-TOTP method without an injected verifier is unchanged", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-other@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Other WS");
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: ["signed_ticket"] },
    });

    const short = await decide(server, session, approval.id, { method: "signed_ticket", proof: "short" });
    assert.equal(short.status, 403);
    assert.equal(short.body.error?.details?.reason, "proof_rejected");

    const unlisted = await decide(server, session, approval.id, { method: "totp", proof: "123456" });
    assert.equal(unlisted.status, 403);
    assert.equal(unlisted.body.error?.details?.reason, "totp_method_not_allowed");

    const allowed = await decide(server, session, approval.id, {
      method: "signed_ticket",
      proof: "ticket-8chars",
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.decision?.stepUp?.method, "signed_ticket");
  } finally {
    await server.close();
  }
});

test("a valid TOTP proof also satisfies the configured high-risk step-up path", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-highrisk@example.test");
    const workspace = await createWorkspace(server, session, "TOTP High Risk WS");
    const secret = await enrollTotp(server, session);
    // No record-level stepUp: the default high/critical policy is the gate.
    const approval = await makeApproval(server, session, workspace.id, { riskLevel: "critical" });
    await passwordStepUp(server, session);

    const refused = await decide(server, session, approval.id, { method: "totp", proof: "000000" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.details?.reason, "totp_code_invalid");
    assertNoMutation(server, approval.id, workspace.id);

    const allowed = await decide(server, session, approval.id, { method: "totp", proof: freshCode(secret) });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.equal(allowed.body.approval.decision?.stepUp?.method, "totp");
  } finally {
    await server.close();
  }
});

test("a quorum vote with a valid TOTP code is recorded with stepUpVerified", async () => {
  const server = await startTestServer();
  try {
    const first = await registerUser(server, "totp-quorum-a@example.test");
    const workspace = await createWorkspace(server, first, "TOTP Quorum WS");
    const secondEmail = "totp-quorum-b@example.test";
    await registerUser(server, secondEmail);
    await addMemberOrFail(server, first, workspace.id, secondEmail, "approver");
    const login = await api<{ user: { id: string }; csrfToken: string }>(server.baseUrl, "POST", "/api/v1/auth/login", {
      body: { email: secondEmail, password: TEST_PASSWORD },
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const second = {
      user: login.body.user,
      csrfToken: login.body.csrfToken,
      expiresAt: "",
      cookie: login.setCookie.map((entry) => entry.split(";")[0]).join("; "),
    } as AuthSession;

    const firstSecret = await enrollTotp(server, first);
    const secondSecret = await enrollTotp(server, second);
    const approval = await makeApproval(server, first, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
      quorum: { m: 2, n: 2 },
    });

    const wrong = await decide(server, first, approval.id, { method: "totp", proof: "000000" });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error?.details?.reason, "totp_code_invalid");
    assert.equal(server.repo.approvalVotes(approval.id).length, 0);

    const one = await decide(server, first, approval.id, { method: "totp", proof: freshCode(firstSecret) });
    assert.equal(one.status, 202, JSON.stringify(one.body));
    assert.equal(one.body.approval.status, "pending");
    assert.equal(one.body.approval.votes?.[0]?.stepUpVerified, true);

    const two = await decide(server, second, approval.id, { method: "totp", proof: freshCode(secondSecret) });
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.equal(two.body.approval.status, "approved");
    assert.equal(two.body.approval.votes?.length, 2);
    for (const vote of two.body.approval.votes ?? []) {
      assert.equal(vote.stepUpVerified, true);
      assert.equal(vote.decision, "approve");
    }
    // The decision payload still verifies end to end after two TOTP votes.
    assert.equal(verifyApprovals(server.repo, workspace.id).valid, true);
  } finally {
    await server.close();
  }
});

test("an injected verifier still owns proof verification, including for totp", async () => {
  const seen: string[] = [];
  const verifier: StepUpVerifier = ({ proof }) => {
    seen.push(`${proof.method}:${proof.proof}`);
    return proof.proof === "verifier-says-yes";
  };
  const server = await startTestServer({}, { stepUpVerifier: verifier });
  try {
    const session = await registerUser(server, "totp-injected@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Injected WS");
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const refused = await decide(server, session, approval.id, { method: "totp", proof: "000000" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.details?.reason, "verifier_rejected");

    const allowed = await decide(server, session, approval.id, {
      method: "totp",
      proof: "verifier-says-yes",
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.decision?.stepUp?.verified, true);
    assert.deepEqual(seen, ["totp:000000", "totp:verifier-says-yes"]);
  } finally {
    await server.close();
  }
});

test("a deny with an invalid TOTP proof is still allowed", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-deny@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Deny WS");
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: SESSION_METHODS },
    });

    const denied = await decide(server, session, approval.id, { method: "totp", proof: "000000" }, "deny");
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(denied.body.approval.status, "refused");
    assert.equal(denied.body.approval.decision?.stepUp, null);
  } finally {
    await server.close();
  }
});

/**
 * Pluggable step-up proof verifier and TOTP step-up.
 *
 * A deployment may inject a `StepUpVerifier` on the decision path. When it is
 * configured it must return literal `true` for every approval that requires
 * step-up; a missing proof, a rejection, a throw or a non-boolean refuses the
 * decision. The session step-up from #336 is still required and is never
 * skipped by the verifier. `POST /api/v1/auth/step-up` also accepts a TOTP code
 * from an enrolled authenticator, with invalid codes counted toward lockout.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-stepup-verifier.test.ts
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { Repository } from "../src/db/repository.ts";
import { totpCode } from "../src/auth/mfa.ts";
import type { StepUpVerifier } from "../src/approvals/service.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { TEST_PASSWORD, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

const ACTION_INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

interface ApprovalShape {
  id: string;
  status: string;
  riskLevel: string;
  decision?: { stepUp: { verified: boolean; method: string | null } | null } | null;
}

interface ErrorBody {
  error?: { code: string; details?: { reason?: string } };
}

async function createApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  riskLevel: string,
  stepUp?: { required: boolean; methods: string[] },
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
      ...(stepUp ? { stepUp } : {}),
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
) {
  return api<{ approval: ApprovalShape } & ErrorBody>(
    server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { decision: "approve", reason: "test", ...(stepUp ? { stepUp } : {}) },
    },
  );
}

async function passwordStepUp(server: TestServer, session: AuthSession) {
  return api<{ stepUp: { method: string } }>(server.baseUrl, "POST", "/api/v1/auth/step-up", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { password: TEST_PASSWORD },
  });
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

test("an injected verifier that accepts the proof allows the decision", async () => {
  const verifier: StepUpVerifier = ({ proof }) => proof.proof === "valid-ticket";
  const server = await startTestServer({}, { stepUpVerifier: verifier });
  try {
    const session = await registerUser(server, "verifier-pass@example.test");
    const workspace = await createWorkspace(server, session, "Verifier Pass WS");
    const approval = await createApproval(server, session, workspace.id, "high");

    // The session step-up is still required: a valid proof alone is not enough.
    const withoutSession = await decide(server, session, approval.id, {
      method: "signed_ticket",
      proof: "valid-ticket",
    });
    assert.equal(withoutSession.status, 403);
    assert.equal(withoutSession.body.error?.code, "step_up_required");

    assert.equal((await passwordStepUp(server, session)).status, 200);
    const allowed = await decide(server, session, approval.id, { method: "signed_ticket", proof: "valid-ticket" });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.equal(allowed.body.approval.decision?.stepUp?.verified, true);
    assert.equal(allowed.body.approval.decision?.stepUp?.method, "signed_ticket");
  } finally {
    await server.close();
  }
});

test("a verifier that rejects the proof refuses the decision", async () => {
  const verifier: StepUpVerifier = () => false;
  const server = await startTestServer({}, { stepUpVerifier: verifier });
  try {
    const session = await registerUser(server, "verifier-fail@example.test");
    const workspace = await createWorkspace(server, session, "Verifier Fail WS");
    const approval = await createApproval(server, session, workspace.id, "high");
    assert.equal((await passwordStepUp(server, session)).status, 200);

    const refused = await decide(server, session, approval.id, { method: "signed_ticket", proof: "anything" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "verifier_rejected");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("a verifier that throws or returns a non-boolean refuses the decision", async () => {
  const throwing: StepUpVerifier = () => {
    throw new Error("verifier backend down");
  };
  const server = await startTestServer({}, { stepUpVerifier: throwing });
  try {
    const session = await registerUser(server, "verifier-error@example.test");
    const workspace = await createWorkspace(server, session, "Verifier Error WS");
    const approval = await createApproval(server, session, workspace.id, "high");
    assert.equal((await passwordStepUp(server, session)).status, 200);

    const refused = await decide(server, session, approval.id, { method: "signed_ticket", proof: "anything" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.details?.reason, "verifier_error");
  } finally {
    await server.close();
  }

  const truthy: StepUpVerifier = (() => ({ ok: true })) as unknown as StepUpVerifier;
  const second = await startTestServer({}, { stepUpVerifier: truthy });
  try {
    const session = await registerUser(second, "verifier-truthy@example.test");
    const workspace = await createWorkspace(second, session, "Verifier Truthy WS");
    const approval = await createApproval(second, session, workspace.id, "high");
    assert.equal((await passwordStepUp(second, session)).status, 200);
    const refused = await decide(second, session, approval.id, { method: "signed_ticket", proof: "anything" });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.details?.reason, "verifier_rejected");
  } finally {
    await second.close();
  }
});

test("a configured verifier refuses a decision that supplies no proof", async () => {
  const verifier: StepUpVerifier = () => true;
  const server = await startTestServer({}, { stepUpVerifier: verifier });
  try {
    const session = await registerUser(server, "verifier-missing@example.test");
    const workspace = await createWorkspace(server, session, "Verifier Missing WS");
    const approval = await createApproval(server, session, workspace.id, "high");
    assert.equal((await passwordStepUp(server, session)).status, 200);

    const refused = await decide(server, session, approval.id);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error?.details?.reason, "proof_required");
  } finally {
    await server.close();
  }
});

test("TOTP is accepted as a step-up method for high-risk approvals", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-stepup@example.test");
    const workspace = await createWorkspace(server, session, "TOTP Step-Up WS");
    const secret = await enrollTotp(server, session);
    const approval = await createApproval(server, session, workspace.id, "critical");

    // Activation spends the current step; the next step is fresh and inside
    // the verifier's +/-1 window.
    const stepped = await api<{ stepUp: { method: string; active: boolean } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/step-up",
      {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { totpCode: totpCode(secret, Date.now() + 30_000) },
      },
    );
    assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
    assert.equal(stepped.body.stepUp.method, "totp");
    assert.equal(stepped.body.stepUp.active, true);

    const me = await api<{ stepUp: { method: string; active: boolean } }>(server.baseUrl, "GET", "/api/v1/auth/me", {
      cookie: session.cookie,
    });
    assert.equal(me.body.stepUp.method, "totp");

    const allowed = await decide(server, session, approval.id);
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("an invalid TOTP code is refused and counts toward lockout", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-invalid@example.test");
    await enrollTotp(server, session);

    let lastStatus = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const refused = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/step-up", {
        cookie: session.cookie,
        csrf: session.csrfToken,
        body: { totpCode: "000000" },
      });
      lastStatus = refused.status;
      assert.notEqual(refused.status, 200);
    }
    // The fifth failed attempt reaches the email limit and is a 429.
    assert.equal(lastStatus, 429);
    const locked = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/step-up", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { password: TEST_PASSWORD },
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error?.code, "account_locked");
  } finally {
    await server.close();
  }
});

test("TOTP step-up is refused clearly when the account has no TOTP enrolled", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "totp-absent@example.test");
    const refused = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/step-up", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { totpCode: "123456" },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error?.code, "totp_not_enrolled");
  } finally {
    await server.close();
  }
});

test("a TOTP step-up persists across a restart with its method", () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-stepup-totp-"));
  const dbPath = join(dir, "stepup.sqlite");
  try {
    const now = new Date();
    const first = new Repository(dbPath);
    const user = first.createUser({
      id: `usr_${randomUUID()}`,
      email: `restart-totp-${randomUUID()}@example.test`,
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
    first.markSessionStepUp(session.id, now.toISOString(), "totp");
    first.close();

    const second = new Repository(dbPath);
    try {
      const reopened = second.sessionById(session.id);
      assert.equal(reopened?.stepUpAt, now.toISOString());
      assert.equal(reopened?.stepUpMethod, "totp");
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Durable lockout for failed control-plane approval step-up proofs.
 *
 * The approval decide route and service reuse `LoginLockout` +
 * `login_lockouts` under the per-user bucket `approval-stepup:<userId>`. These
 * tests drive the real HTTP router against SQLite with real TOTP enrollment:
 * N invalid proofs lock approve decisions (429 + Retry-After) with no decision,
 * vote, audit row or receipt; a locked caller is refused even with a correct
 * code; deny stays allowed; another user is unaffected; a success clears the
 * bucket; configuration refusals do not consume the budget; and the raw code
 * never appears in a response or in the database.
 *
 * See docs/APPROVALS.md ("Approval step-up proof lockout").
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-stepup-lockout.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  DEFAULT_LOGIN_LOCKOUT,
  loadConfig,
  type AppConfig,
  type LoginLockoutConfig,
} from "../src/config.ts";
import { createApp } from "../src/app.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { totpCode } from "../src/auth/mfa.ts";
import type { LockoutLogger } from "../src/auth/lockout.ts";
import {
  approvalStepUpLockoutError,
  approvalStepUpLockoutKey,
  createApprovalStepUpLockoutWithStore,
} from "../src/approvals/stepup-lockout.ts";
import { verifyApprovals, type StepUpVerifier } from "../src/approvals/service.ts";
import { api, type ApiCallResult, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  addMemberOrFail,
  createWorkspace,
  loginUser,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const ACTION_INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

const LOCKOUT: LoginLockoutConfig = {
  ...DEFAULT_LOGIN_LOCKOUT,
  emailLimit: 3,
  ipLimit: 3,
  windowMs: 60_000,
  lockoutMs: 120_000,
};

interface ClockServer extends TestServer {
  nowMs(): number;
  advance(ms: number): void;
}

interface StepUpDto {
  verified: boolean;
  method: string | null;
  proofDigest: string | null;
}

interface ApprovalShape {
  id: string;
  status: string;
  decision?: { outcome: string; stepUp: StepUpDto | null; signature: string | null } | null;
}

interface DecideBody {
  approval: ApprovalShape;
  error?: { code: string; message?: string; details?: Record<string, unknown> };
}

interface ErrorBody {
  error?: { code: string; message?: string; details?: { reason?: string; retryAfterSeconds?: number } };
}

async function startClockServer(
  overrides: Partial<AppConfig> = {},
  deps: { stepUpVerifier?: StepUpVerifier } = {},
): Promise<ClockServer> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-stepup-lockout-"));
  const config: AppConfig = {
    ...loadConfig({
      DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef",
    } as NodeJS.ProcessEnv),
    dbPath: join(dir, "test.sqlite"),
    secureCookies: false,
    ...overrides,
  };
  let current = Date.now();
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  const app = createApp({
    config,
    repo,
    events,
    now: () => new Date(current),
    ...(deps.stepUpVerifier ? { stepUpVerifier: deps.stepUpVerifier } : {}),
  });
  const httpServer: Server = createServer((req, res) => {
    void app.handle(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    repo,
    config,
    events,
    nowMs: () => current,
    advance(ms: number) {
      current += ms;
    },
    async close() {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function makeApproval(
  server: ClockServer,
  session: AuthSession,
  workspaceId: string,
  opts: {
    stepUp?: { required: boolean; methods: string[] };
    riskLevel?: string;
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
      stepUp: opts.stepUp ?? { required: true, methods: ["totp"] },
    },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

function decide(
  server: ClockServer,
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

/** Enroll and activate TOTP at the server's current clock. */
async function enrollTotp(server: ClockServer, session: AuthSession): Promise<string> {
  const enrolled = await api<{ secret: string }>(server.baseUrl, "POST", "/api/v1/auth/mfa/enroll", {
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  const secret = enrolled.body.secret;
  const activated = await api(server.baseUrl, "POST", "/api/v1/auth/mfa/activate", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { code: totpCode(secret, server.nowMs()) },
  });
  assert.equal(activated.status, 200, JSON.stringify(activated.body));
  return secret;
}

/** A code for the next step: activation spent the current one. */
function freshCode(server: ClockServer, secret: string): string {
  return totpCode(secret, server.nowMs() + 30_000);
}

/** A 6-digit code that is guaranteed not to match the +/-1 step window. */
function invalidCode(secret: string, nowMs: number): string {
  for (let candidate = 0; candidate < 5; candidate += 1) {
    const code = String(candidate).padStart(6, "0");
    const matches = [-30_000, 0, 30_000].some((offset) => totpCode(secret, nowMs + offset) === code);
    if (!matches) return code;
  }
  throw new Error("could not find an invalid TOTP code for this step");
}

function assertNoRawCodeInResponse(result: ApiCallResult<unknown>, code: string): void {
  assert.equal(JSON.stringify(result.body).includes(code), false, "raw code leaked in response body");
  result.headers.forEach((value) => {
    assert.equal(value.includes(code), false, "raw code leaked in response header");
  });
}

function assertNoRawCodeInDatabase(server: ClockServer, code: string): void {
  for (const table of ["approvals", "approval_audit", "approval_votes", "login_lockouts", "user_mfa"]) {
    const rows = server.repo.db.prepare(`SELECT * FROM ${table}`).all();
    assert.equal(
      JSON.stringify(rows).includes(code),
      false,
      `raw code leaked into ${table}`,
    );
  }
}

function assertApprovalUntouched(server: ClockServer, approvalId: string, workspaceId: string): void {
  const row = server.repo.approvalById(approvalId);
  assert.equal(row?.status, "pending");
  assert.equal(row?.decidedAt, null);
  assert.equal(row?.auditRef, null);
  assert.equal(row?.receiptRef, null);
  assert.equal(server.repo.approvalVotes(approvalId).length, 0);
  assert.equal(server.repo.verifyApprovalAudit(workspaceId).count, 0);
}

/** Spend N-1 failures then assert the threshold attempt is the first 429. */
async function lockUser(
  server: ClockServer,
  session: AuthSession,
  secret: string,
  approvalId: string,
): Promise<string> {
  const wrong = invalidCode(secret, server.nowMs());
  for (let attempt = 1; attempt < LOCKOUT.emailLimit; attempt += 1) {
    const refused = await decide(server, session, approvalId, { method: "totp", proof: wrong });
    assert.equal(refused.status, 403, `attempt ${attempt}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error?.code, "step_up_required");
    assert.equal(refused.body.error?.details?.reason, "totp_code_invalid");
    assertNoRawCodeInResponse(refused, wrong);
  }
  const threshold = await decide(server, session, approvalId, { method: "totp", proof: wrong });
  assert.equal(threshold.status, 429, JSON.stringify(threshold.body));
  assert.equal(threshold.body.error?.code, "account_locked");
  assertNoRawCodeInResponse(threshold, wrong);
  return wrong;
}

test("N invalid TOTP proofs lock approve decisions at the configured limit with 429 + Retry-After and no mutation", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-threshold@example.test");
    const workspace = await createWorkspace(server, session, "Threshold WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id);

    const wrong = invalidCode(secret, server.nowMs());
    for (let attempt = 1; attempt < LOCKOUT.emailLimit; attempt += 1) {
      const refused = await decide(server, session, approval.id, { method: "totp", proof: wrong });
      assert.equal(refused.status, 403, `attempt ${attempt}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error?.code, "step_up_required");
      assert.equal(refused.body.error?.details?.reason, "totp_code_invalid");
      assertApprovalUntouched(server, approval.id, workspace.id);
      assertNoRawCodeInResponse(refused, wrong);
    }

    // The attempt that crosses the limit is refused immediately.
    const threshold = await decide(server, session, approval.id, { method: "totp", proof: wrong });
    assert.equal(threshold.status, 429, JSON.stringify(threshold.body));
    assert.equal(threshold.body.error?.code, "account_locked");
    assert.equal(threshold.body.error?.details?.retryAfterSeconds, LOCKOUT.lockoutMs / 1000);
    assert.equal(Number(threshold.headers.get("retry-after")), LOCKOUT.lockoutMs / 1000);
    assertApprovalUntouched(server, approval.id, workspace.id);
    assertNoRawCodeInResponse(threshold, wrong);
    assertNoRawCodeInDatabase(server, wrong);

    const row = server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id));
    assert.equal(row?.failureCount, LOCKOUT.emailLimit);
    assert.equal(row?.lockedUntilMs, server.nowMs() + LOCKOUT.lockoutMs);
  } finally {
    await server.close();
  }
});

test("while locked a valid TOTP code is refused 429; after lockout expiry it succeeds", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-while-locked@example.test");
    const workspace = await createWorkspace(server, session, "While Locked WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id);

    await lockUser(server, session, secret, approval.id);
    assertApprovalUntouched(server, approval.id, workspace.id);

    // A correct code while locked is still a 429 and verifies nothing: the
    // TOTP verifier is never reached, so the replay high-water mark is unchanged.
    const stepBefore = server.repo.db
      .prepare("SELECT last_used_step AS step FROM user_mfa WHERE user_id = ?")
      .get(session.user.id)?.step;
    const validWhileLocked = freshCode(server, secret);
    const stillLocked = await decide(server, session, approval.id, {
      method: "totp",
      proof: validWhileLocked,
    });
    assert.equal(stillLocked.status, 429, JSON.stringify(stillLocked.body));
    assert.equal(stillLocked.body.error?.code, "account_locked");
    assert.ok(Number(stillLocked.headers.get("retry-after")) > 0);
    assertApprovalUntouched(server, approval.id, workspace.id);
    assertNoRawCodeInResponse(stillLocked, validWhileLocked);
    assert.equal(
      server.repo.db
        .prepare("SELECT last_used_step AS step FROM user_mfa WHERE user_id = ?")
        .get(session.user.id)?.step,
      stepBefore,
    );

    // Move past both the lockout and window, then a fresh code succeeds.
    server.advance(LOCKOUT.lockoutMs + 1_000);
    const afterExpiryCode = freshCode(server, secret);
    const allowed = await decide(server, session, approval.id, {
      method: "totp",
      proof: afterExpiryCode,
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.equal(allowed.body.approval.decision?.stepUp?.verified, true);
    assert.equal(allowed.body.approval.decision?.stepUp?.method, "totp");
    assert.equal(allowed.body.approval.decision?.stepUp?.proofDigest, sha256Hex(afterExpiryCode));
    assertNoRawCodeInResponse(allowed, afterExpiryCode);
    assertNoRawCodeInDatabase(server, afterExpiryCode);
    assert.equal(
      server.repo.db
        .prepare("SELECT decision_step_up_json AS value FROM approvals WHERE id = ?")
        .get(approval.id)?.value,
      JSON.stringify({
        verified: true,
        method: "totp",
        proofDigest: sha256Hex(afterExpiryCode),
      }),
    );
    // The successful proof cleared the bucket.
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, 1);
    assert.equal(verifyApprovals(server.repo, workspace.id).valid, true);
  } finally {
    await server.close();
  }
});

test("a successful proof resets the failure count", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-reset@example.test");
    const workspace = await createWorkspace(server, session, "Reset WS");
    const secret = await enrollTotp(server, session);
    const first = await makeApproval(server, session, workspace.id);
    const second = await makeApproval(server, session, workspace.id);

    const wrong = invalidCode(secret, server.nowMs());
    for (let i = 0; i < LOCKOUT.emailLimit - 1; i += 1) {
      const refused = await decide(server, session, first.id, { method: "totp", proof: wrong });
      assert.equal(refused.status, 403);
    }
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id))?.failureCount, 2);

    const valid = freshCode(server, secret);
    const ok = await decide(server, session, first.id, { method: "totp", proof: valid });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.approval.status, "approved");
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);

    // If the count had not reset these two failures would cross the limit.
    const afterFirst = await decide(server, session, second.id, { method: "totp", proof: wrong });
    assert.equal(afterFirst.status, 403, JSON.stringify(afterFirst.body));
    const afterSecond = await decide(server, session, second.id, { method: "totp", proof: wrong });
    assert.equal(afterSecond.status, 403, JSON.stringify(afterSecond.body));
    assert.equal(server.repo.approvalById(second.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("a different user is not affected by the first user's failures", async () => {
  const server = await startClockServer({ loginLockout: { ...LOCKOUT, ipLimit: 99 } });
  try {
    const first = await registerUser(server, "stepup-user-a@example.test");
    const workspace = await createWorkspace(server, first, "Two Users WS");
    const secondEmail = "stepup-user-b@example.test";
    await registerUser(server, secondEmail);
    await addMemberOrFail(server, first, workspace.id, secondEmail, "approver");
    const login = await loginUser(server, secondEmail, TEST_PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const second = {
      user: (login.body as { user: AuthSession["user"] }).user,
      csrfToken: (login.body as { csrfToken: string }).csrfToken,
      expiresAt: "",
      cookie: login.setCookie.map((entry) => entry.split(";")[0]).join("; "),
    } as AuthSession;

    const firstSecret = await enrollTotp(server, first);
    const secondSecret = await enrollTotp(server, second);
    const firstApproval = await makeApproval(server, first, workspace.id);
    const secondApproval = await makeApproval(server, first, workspace.id);

    await lockUser(server, first, firstSecret, firstApproval.id);
    assertApprovalUntouched(server, firstApproval.id, workspace.id);

    const secondDecision = await decide(server, second, secondApproval.id, {
      method: "totp",
      proof: freshCode(server, secondSecret),
    });
    assert.equal(secondDecision.status, 200, JSON.stringify(secondDecision.body));
    assert.equal(secondDecision.body.approval.status, "approved");

    // The first user is still locked.
    const stillLocked = await decide(server, first, firstApproval.id, {
      method: "totp",
      proof: freshCode(server, firstSecret),
    });
    assert.equal(stillLocked.status, 429);
    assert.equal(stillLocked.body.error?.code, "account_locked");
  } finally {
    await server.close();
  }
});

test("a workspace owner can unlock a member's login and approval step-up lockouts", async () => {
  const server = await startClockServer({ loginLockout: { ...LOCKOUT, ipLimit: 99 } });
  try {
    const owner = await registerUser(server, "unlock-owner@example.test");
    const workspace = await createWorkspace(server, owner, "Unlock Lockouts WS");
    const targetEmail = "unlock-member@example.test";
    await registerUser(server, targetEmail);
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "approver");

    const login = await loginUser(server, targetEmail, TEST_PASSWORD);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const target = {
      user: (login.body as { user: AuthSession["user"] }).user,
      csrfToken: (login.body as { csrfToken: string }).csrfToken,
      expiresAt: "",
      cookie: login.setCookie.map((entry) => entry.split(";")[0]).join("; "),
    } as AuthSession;

    const secret = await enrollTotp(server, target);
    const approval = await makeApproval(server, owner, workspace.id);
    await lockUser(server, target, secret, approval.id);
    assert.ok(server.repo.loadLoginLockout(approvalStepUpLockoutKey(target.user.id)) !== null);

    // Lock the login email bucket as well (ipLimit is high enough not to interfere).
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 401);
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 401);
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 429);
    assert.ok(server.repo.loadLoginLockout(`email:${targetEmail}`) !== null);

    const unlocked = await api<{
      unlocked: { userId: string; buckets: { loginEmail: boolean; approvalStepUp: boolean } };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspace.id}/lockouts/unlock`, {
      body: { email: targetEmail },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(unlocked.status, 200, JSON.stringify(unlocked.body));
    assert.equal(unlocked.body.unlocked.userId, target.user.id);
    assert.deepEqual(unlocked.body.unlocked.buckets, { loginEmail: true, approvalStepUp: true });
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(target.user.id)), null);
    assert.equal(server.repo.loadLoginLockout(`email:${targetEmail}`), null);

    // Login now reaches the MFA challenge instead of the lockout.
    const relogin = await loginUser(server, targetEmail, TEST_PASSWORD);
    assert.equal(relogin.status, 200, JSON.stringify(relogin.body));
    assert.equal((relogin.body as { mfaRequired?: boolean }).mfaRequired, true);

    // The approval can be decided with a fresh code immediately after the unlock.
    const allowed = await decide(server, target, approval.id, {
      method: "totp",
      proof: freshCode(server, secret),
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.equal(allowed.body.approval.decision?.stepUp?.verified, true);
  } finally {
    await server.close();
  }
});

test("approval failures do not lock login and login failures do not consume the approval budget", async () => {
  const server = await startClockServer({ loginLockout: { ...LOCKOUT, ipLimit: 99 } });
  try {
    // User A: lock the approval bucket, then password login still works (MFA challenge is returned).
    const first = await registerUser(server, "stepup-ns-a@example.test");
    const workspace = await createWorkspace(server, first, "Namespace WS");
    const firstSecret = await enrollTotp(server, first);
    const firstApproval = await makeApproval(server, first, workspace.id);
    await lockUser(server, first, firstSecret, firstApproval.id);
    const loginAfterApprovalLock = await loginUser(server, "stepup-ns-a@example.test", TEST_PASSWORD);
    assert.equal(loginAfterApprovalLock.status, 200, JSON.stringify(loginAfterApprovalLock.body));

    // User B: fill the login email bucket, then an approval with a valid TOTP still succeeds.
    const second = await registerUser(server, "stepup-ns-b@example.test");
    await addMemberOrFail(server, first, workspace.id, "stepup-ns-b@example.test", "approver");
    const secondSecret = await enrollTotp(server, second);
    const secondApproval = await makeApproval(server, first, workspace.id);
    for (let attempt = 1; attempt <= LOCKOUT.emailLimit; attempt += 1) {
      const login = await loginUser(server, "stepup-ns-b@example.test", "wrong-password");
      if (attempt < LOCKOUT.emailLimit) {
        assert.equal(login.status, 401);
      } else {
        assert.equal(login.status, 429);
      }
    }
    assert.equal(server.repo.loadLoginLockout("email:stepup-ns-b@example.test")?.failureCount, LOCKOUT.emailLimit);

    const approved = await decide(server, second, secondApproval.id, {
      method: "totp",
      proof: freshCode(server, secondSecret),
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.approval.status, "approved");
  } finally {
    await server.close();
  }
});

test("deny decisions are not blocked while the user is locked and do not clear the lockout", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-deny@example.test");
    const workspace = await createWorkspace(server, session, "Deny WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id);
    const another = await makeApproval(server, session, workspace.id);

    const wrong = await lockUser(server, session, secret, approval.id);

    const denied = await decide(server, session, approval.id, { method: "totp", proof: wrong }, "deny");
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(denied.body.approval.status, "refused");
    assert.equal(denied.body.approval.decision?.stepUp, null);
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, 1);

    // Deny did not clear the approval step-up lockout: a valid approve is still refused.
    const stillLocked = await decide(server, session, another.id, {
      method: "totp",
      proof: freshCode(server, secret),
    });
    assert.equal(stillLocked.status, 429);
    assert.equal(stillLocked.body.error?.code, "account_locked");
    assert.equal(server.repo.approvalById(another.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("configuration and state refusals do not consume the approval step-up budget", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-config@example.test");
    const workspace = await createWorkspace(server, session, "Config WS");
    const attempts = LOCKOUT.emailLimit + 1;

    // Not enrolled: 403 totp_not_enrolled every time, never 429.
    const notEnrolled = await makeApproval(server, session, workspace.id);
    for (let i = 0; i < attempts; i += 1) {
      const refused = await decide(server, session, notEnrolled.id, { method: "totp", proof: "000000" });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error?.details?.reason, "totp_not_enrolled");
    }
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);

    const secret = await enrollTotp(server, session);

    // The record does not list totp.
    const wrongMethod = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: ["webauthn"] },
    });
    for (let i = 0; i < attempts; i += 1) {
      const refused = await decide(server, session, wrongMethod.id, {
        method: "totp",
        proof: freshCode(server, secret),
      });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error?.details?.reason, "totp_method_not_allowed");
    }
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);

    // Missing master key.
    const withTotp = await makeApproval(server, session, workspace.id);
    const savedMasterKey = server.config.masterKey;
    server.config.masterKey = "";
    for (let i = 0; i < attempts; i += 1) {
      const refused = await decide(server, session, withTotp.id, {
        method: "totp",
        proof: freshCode(server, secret),
      });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error?.details?.reason, "totp_master_key_missing");
    }
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);

    // Wrong master key: the stored secret cannot be unwrapped.
    server.config.masterKey = "a-different-master-key-0123456789abcdef";
    for (let i = 0; i < attempts; i += 1) {
      const refused = await decide(server, session, withTotp.id, {
        method: "totp",
        proof: freshCode(server, secret),
      });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.error?.details?.reason, "totp_secret_unreadable");
    }
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);
    server.config.masterKey = savedMasterKey;
    assertApprovalUntouched(server, withTotp.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("malformed and replayed TOTP proofs count toward the same budget", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-replay@example.test");
    const workspace = await createWorkspace(server, session, "Replay WS");
    const secret = await enrollTotp(server, session);
    const first = await makeApproval(server, session, workspace.id);
    const second = await makeApproval(server, session, workspace.id);

    const valid = freshCode(server, secret);
    const ok = await decide(server, session, first.id, { method: "totp", proof: valid });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, 1);

    // Malformed shape: failure 1.
    const malformed = await decide(server, session, second.id, { method: "totp", proof: "12345" });
    assert.equal(malformed.status, 403, JSON.stringify(malformed.body));
    assert.equal(malformed.body.error?.details?.reason, "totp_code_shape_invalid");

    // Replay of the spent code: failure 2.
    const replay = await decide(server, session, second.id, { method: "totp", proof: valid });
    assert.equal(replay.status, 403, JSON.stringify(replay.body));
    assert.equal(replay.body.error?.details?.reason, "totp_code_replayed");
    assertNoRawCodeInResponse(replay, valid);

    // Second replay crosses the limit: failure 3 -> 429, still no mutation.
    const threshold = await decide(server, session, second.id, { method: "totp", proof: valid });
    assert.equal(threshold.status, 429, JSON.stringify(threshold.body));
    assert.equal(threshold.body.error?.code, "account_locked");
    assertNoRawCodeInResponse(threshold, valid);
    assert.equal(server.repo.approvalById(second.id)?.status, "pending");
    assert.equal(server.repo.approvalVotes(second.id).length, 0);
    assert.equal(server.repo.verifyApprovalAudit(workspace.id).count, 1);
  } finally {
    await server.close();
  }
});

test("injected verifier rejection and throw count; a locked caller never reaches the verifier", async () => {
  const calls: string[] = [];
  const verifier: StepUpVerifier = ({ proof }) => {
    calls.push(proof.proof);
    if (proof.proof === "throw") throw new Error("verifier down");
    return proof.proof === "accept";
  };
  const server = await startClockServer({ loginLockout: LOCKOUT }, { stepUpVerifier: verifier });
  try {
    const session = await registerUser(server, "stepup-verifier-lockout@example.test");
    const workspace = await createWorkspace(server, session, "Verifier Lockout WS");
    const approval = await makeApproval(server, session, workspace.id, {
      stepUp: { required: true, methods: ["signed_ticket"] },
    });

    const rejected = await decide(server, session, approval.id, { method: "signed_ticket", proof: "bad-1" });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error?.details?.reason, "verifier_rejected");

    const thrown = await decide(server, session, approval.id, { method: "signed_ticket", proof: "throw" });
    assert.equal(thrown.status, 403);
    assert.equal(thrown.body.error?.details?.reason, "verifier_error");

    const threshold = await decide(server, session, approval.id, { method: "signed_ticket", proof: "bad-2" });
    assert.equal(threshold.status, 429, JSON.stringify(threshold.body));
    assert.equal(threshold.body.error?.code, "account_locked");
    assert.deepEqual(calls, ["bad-1", "throw", "bad-2"]);

    // The lockout check runs before proof verification: no verifier call.
    const locked = await decide(server, session, approval.id, { method: "signed_ticket", proof: "accept" });
    assert.equal(locked.status, 429);
    assert.deepEqual(calls, ["bad-1", "throw", "bad-2"]);
    assertApprovalUntouched(server, approval.id, workspace.id);

    // After the lockout expires the verifier accepts and the bucket clears.
    server.advance(LOCKOUT.lockoutMs + 1_000);
    const allowed = await decide(server, session, approval.id, { method: "signed_ticket", proof: "accept" });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(allowed.body.approval.status, "approved");
    assert.deepEqual(calls, ["bad-1", "throw", "bad-2", "accept"]);
    assert.equal(server.repo.loadLoginLockout(approvalStepUpLockoutKey(session.user.id)), null);
  } finally {
    await server.close();
  }
});

test("a lockout store read failure fails closed on the decide route with 429 lockout_unavailable", async () => {
  const server = await startClockServer({ loginLockout: LOCKOUT });
  try {
    const session = await registerUser(server, "stepup-store-down@example.test");
    const workspace = await createWorkspace(server, session, "Store Down WS");
    const secret = await enrollTotp(server, session);
    const approval = await makeApproval(server, session, workspace.id);

    server.repo.loadLoginLockout = () => {
      throw new Error("lockout store down");
    };
    const refused = await decide(server, session, approval.id, { method: "totp", proof: freshCode(server, secret) });
    assert.equal(refused.status, 429, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "lockout_unavailable");
    assert.equal(refused.body.error?.details?.retryAfterSeconds, 60);
    assert.equal(Number(refused.headers.get("retry-after")), 60);
    assertApprovalUntouched(server, approval.id, workspace.id);
  } finally {
    await server.close();
  }
});

test("the approval lockout wrapper maps a store read failure to lockout_unavailable", () => {
  const silent: LockoutLogger = { warn() {} };
  const lockout = createApprovalStepUpLockoutWithStore(
    LOCKOUT,
    {
      load() {
        throw new Error("store down");
      },
      save() {
        throw new Error("store down");
      },
      clear() {
        throw new Error("store down");
      },
    },
    silent,
  );
  const verdict = lockout.check("usr_store_fail", 1_000);
  assert.equal(verdict.locked, true);
  assert.equal(verdict.reason, "store_unavailable");
  const error = approvalStepUpLockoutError(verdict);
  assert.equal(error.status, 429);
  assert.equal(error.code, "lockout_unavailable");
  assert.deepEqual(error.details, { retryAfterSeconds: 60 });
});

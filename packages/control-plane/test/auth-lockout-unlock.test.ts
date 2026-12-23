/**
 * Administrative login-lockout unlock.
 *
 * Drives the real HTTP route `POST /api/v1/workspaces/:workspaceId/lockouts/unlock`
 * against a throwaway SQLite file: an admin/owner of a workspace clears the
 * failed-login email bucket of one of that workspace's members, the clear is
 * durable across restarts, and every refusal path (role, cross-workspace
 * target, CSRF, missing auth, unknown email) leaves the lockout in place.
 * IP buckets are deliberately not cleared, and a failing durable delete is a
 * 503 with no success event.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/auth-lockout-unlock.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_LOGIN_LOCKOUT, type LoginLockoutConfig } from "../src/config.ts";
import { emailLockoutKey, ipLockoutKey } from "../src/auth/lockout.ts";
import {
  TEST_PASSWORD,
  addMemberOrFail,
  createWorkspace,
  loginUser,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const LOCKOUT: LoginLockoutConfig = {
  ...DEFAULT_LOGIN_LOCKOUT,
  emailLimit: 3,
  ipLimit: 99,
  windowMs: 60_000,
  lockoutMs: 120_000,
};

interface UnlockBody {
  unlocked: {
    userId: string;
    email: string;
    workspaceId: string;
    buckets: { loginEmail: boolean; approvalStepUp: boolean };
    unlockedAt: string;
  };
}

interface ErrorBody {
  error?: { code: string; message?: string };
}

function unlock(
  server: TestServer,
  workspaceId: string,
  body: unknown,
  opts: { session?: AuthSession; csrf?: boolean; token?: string } = {},
) {
  return api<UnlockBody & ErrorBody>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/lockouts/unlock`,
    {
      body,
      ...(opts.session
        ? {
            cookie: opts.session.cookie,
            ...(opts.csrf === false ? {} : { csrf: opts.session.csrfToken }),
          }
        : {}),
      ...(opts.token ? { token: opts.token } : {}),
    },
  );
}

async function lockEmail(server: TestServer, email: string): Promise<void> {
  assert.equal((await loginUser(server, email, "wrong-password")).status, 401);
  assert.equal((await loginUser(server, email, "wrong-password")).status, 401);
  assert.equal((await loginUser(server, email, "wrong-password")).status, 429);
}

test("a workspace owner unlocks a member's email bucket, durably, with an audit event", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const ownerEmail = "unlock-owner@example.test";
    const targetEmail = "unlock-target@example.test";
    const owner = await registerUser(server, ownerEmail);
    const target = await registerUser(server, targetEmail);
    const workspace = await createWorkspace(server, owner, "Unlock WS");
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "approver");

    await lockEmail(server, targetEmail);
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 429);
    assert.ok(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)) !== null);

    // Case and surrounding whitespace are normalized like the login route.
    const response = await unlock(server, workspace.id, { email: `  ${targetEmail.toUpperCase()}  ` }, { session: owner });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.unlocked.userId, target.user.id);
    assert.equal(response.body.unlocked.email, targetEmail);
    assert.equal(response.body.unlocked.workspaceId, workspace.id);
    assert.deepEqual(response.body.unlocked.buckets, { loginEmail: true, approvalStepUp: true });
    assert.ok(!Number.isNaN(Date.parse(response.body.unlocked.unlockedAt)));

    assert.equal(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)), null);
    const events = server.repo.listEvents(workspace.id);
    const audit = events.find((event) => event.type === "auth.lockout.unlocked");
    assert.ok(audit, "expected an auth.lockout.unlocked event");
    const payload = JSON.parse(audit.payloadJson) as Record<string, unknown>;
    assert.equal(payload.workspaceId, workspace.id);
    assert.equal(payload.actorUserId, owner.user.id);
    assert.equal(payload.actorKind, "session");
    assert.equal(payload.targetUserId, target.user.id);
    assert.equal(payload.targetEmail, targetEmail);
    assert.deepEqual(payload.buckets, ["loginEmail", "approvalStepUp"]);
    assert.equal(JSON.stringify(payload).includes(TEST_PASSWORD), false);

    const loggedIn = await loginUser(server, targetEmail, TEST_PASSWORD);
    assert.equal(loggedIn.status, 200, JSON.stringify(loggedIn.body));

    // Idempotent when no lockout row exists.
    const again = await unlock(server, workspace.id, { email: targetEmail }, { session: owner });
    assert.equal(again.status, 200, JSON.stringify(again.body));
  } finally {
    await server.close();
  }
});

test("the unlock survives a restart on the same SQLite file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-unlock-"));
  const dbPath = join(dir, "restart.sqlite");
  try {
    const first = await startTestServer({ dbPath, loginLockout: LOCKOUT });
    const ownerEmail = "restart-unlock-owner@example.test";
    const targetEmail = "restart-unlock-target@example.test";
    try {
      const owner = await registerUser(first, ownerEmail);
      await registerUser(first, targetEmail);
      const workspace = await createWorkspace(first, owner, "Restart Unlock WS");
      await addMemberOrFail(first, owner, workspace.id, targetEmail, "viewer");
      await lockEmail(first, targetEmail);
      const response = await unlock(first, workspace.id, { email: targetEmail }, { session: owner });
      assert.equal(response.status, 200, JSON.stringify(response.body));
    } finally {
      await first.close();
    }

    const second = await startTestServer({ dbPath, loginLockout: LOCKOUT });
    try {
      const loggedIn = await loginUser(second, targetEmail, TEST_PASSWORD);
      assert.equal(loggedIn.status, 200, JSON.stringify(loggedIn.body));
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("viewers, approvers, outsiders and missing/admin-unrelated callers cannot unlock", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const owner = await registerUser(server, "authz-owner@example.test");
    const viewer = await registerUser(server, "authz-viewer@example.test");
    const approver = await registerUser(server, "authz-approver@example.test");
    const outsider = await registerUser(server, "authz-outsider@example.test");
    const targetEmail = "authz-target@example.test";
    await registerUser(server, targetEmail);

    const workspace = await createWorkspace(server, owner, "Authz WS");
    await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
    await addMemberOrFail(server, owner, workspace.id, approver.user.email, "approver");
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "viewer");

    const otherWorkspace = await createWorkspace(server, outsider, "Other WS");
    await lockEmail(server, targetEmail);

    const byViewer = await unlock(server, workspace.id, { email: targetEmail }, { session: viewer });
    assert.equal(byViewer.status, 403);
    const byApprover = await unlock(server, workspace.id, { email: targetEmail }, { session: approver });
    assert.equal(byApprover.status, 403);
    // Outsider is admin of a different workspace where the target is not a member.
    const byOutsider = await unlock(server, otherWorkspace.id, { email: targetEmail }, { session: outsider });
    assert.equal(byOutsider.status, 403);
    assert.equal(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)) !== null, true);
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 429);

    // Unauthenticated / CSRF-less / malformed requests are refused too.
    const anonymous = await unlock(server, workspace.id, { email: targetEmail });
    assert.equal(anonymous.status, 401);
    const noCsrf = await unlock(server, workspace.id, { email: targetEmail }, { session: owner, csrf: false });
    assert.equal(noCsrf.status, 403);
    const missingEmail = await unlock(server, workspace.id, {}, { session: owner });
    assert.equal(missingEmail.status, 400);
    const invalidEmail = await unlock(server, workspace.id, { email: "not-an-email" }, { session: owner });
    assert.equal(invalidEmail.status, 400);
    const unknown = await unlock(server, workspace.id, { email: "nobody@example.test" }, { session: owner });
    assert.equal(unknown.status, 404);
    assert.equal(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)) !== null, true);

    // The owner still can.
    const byOwner = await unlock(server, workspace.id, { email: targetEmail }, { session: owner });
    assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 200);
  } finally {
    await server.close();
  }
});

test("an admin API token can unlock without CSRF; a viewer token cannot", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const owner = await registerUser(server, "token-unlock-owner@example.test");
    const targetEmail = "token-unlock-target@example.test";
    await registerUser(server, targetEmail);
    const workspace = await createWorkspace(server, owner, "Token Unlock WS");
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "viewer");
    await lockEmail(server, targetEmail);

    const viewerToken = await mintTokenOrFail(server, owner, workspace.id, "viewer-token", "viewer");
    const refused = await unlock(server, workspace.id, { email: targetEmail }, { token: viewerToken.token });
    assert.equal(refused.status, 403);
    assert.equal(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)) !== null, true);

    const adminToken = await mintTokenOrFail(server, owner, workspace.id, "admin-token", "admin");
    const allowed = await unlock(server, workspace.id, { email: targetEmail }, { token: adminToken.token });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 200);
  } finally {
    await server.close();
  }
});

test("unlock clears the email bucket but never the shared IP bucket", async () => {
  const server = await startTestServer({
    loginLockout: { ...LOCKOUT, emailLimit: 99, ipLimit: 3 },
  });
  try {
    const owner = await registerUser(server, "ip-unlock-owner@example.test");
    const targetEmail = "ip-unlock-target@example.test";
    await registerUser(server, targetEmail);
    const workspace = await createWorkspace(server, owner, "IP Unlock WS");
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "viewer");

    // Three failures across the shared loopback address lock the IP bucket;
    // the email bucket (limit 99) is not locked.
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 401);
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 401);
    assert.equal((await loginUser(server, targetEmail, "wrong-password")).status, 429);
    const ipKey = ipLockoutKey("127.0.0.1");
    assert.ok(server.repo.loadLoginLockout(ipKey) !== null);

    const response = await unlock(server, workspace.id, { email: targetEmail }, { session: owner });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(server.repo.loadLoginLockout(emailLockoutKey(targetEmail)), null);
    assert.ok(server.repo.loadLoginLockout(ipKey) !== null);

    // The IP bucket still refuses the login.
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 429);
  } finally {
    await server.close();
  }
});

test("a failing durable clear is a 503, not a claimed unlock, and leaves the lockout active", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const owner = await registerUser(server, "fail-owner@example.test");
    const targetEmail = "fail-target@example.test";
    await registerUser(server, targetEmail);
    const workspace = await createWorkspace(server, owner, "Fail WS");
    await addMemberOrFail(server, owner, workspace.id, targetEmail, "viewer");
    await lockEmail(server, targetEmail);

    const original = server.repo.clearLoginLockout.bind(server.repo);
    server.repo.clearLoginLockout = () => {
      throw new Error("lockout store down");
    };
    try {
      const failed = await unlock(server, workspace.id, { email: targetEmail }, { session: owner });
      assert.equal(failed.status, 503, JSON.stringify(failed.body));
      assert.equal(failed.body.error?.code, "lockout_unlock_failed");
      assert.equal(
        server.repo.listEvents(workspace.id).some((event) => event.type === "auth.lockout.unlocked"),
        false,
      );
      // The store row was never removed, so the account remains locked.
      assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 429);
    } finally {
      server.repo.clearLoginLockout = original;
    }

    const retry = await unlock(server, workspace.id, { email: targetEmail }, { session: owner });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal((await loginUser(server, targetEmail, TEST_PASSWORD)).status, 200);
  } finally {
    await server.close();
  }
});

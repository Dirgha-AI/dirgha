/**
 * Persistent failed-login lockout.
 *
 * Drives the real HTTP login route against a throwaway SQLite file: N failures
 * inside the window lock the normalized email and IP buckets, the response is
 * 429 with `Retry-After`, a successful login clears the email bucket, and a new
 * process on the same file still sees the spent budget. Store failures must
 * fail closed — never turn the limit into "unlimited".
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/auth-lockout.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_LOGIN_LOCKOUT, type LoginLockoutConfig } from "../src/config.ts";
import {
  LoginLockout,
  emailLockoutKey,
  ipLockoutKey,
  type LockoutLogger,
} from "../src/auth/lockout.ts";
import { TEST_PASSWORD, loginUser, registerUser } from "./auth-helpers.ts";
import { startTestServer, type TestServer } from "./support.ts";

const LOCKOUT: LoginLockoutConfig = {
  ...DEFAULT_LOGIN_LOCKOUT,
  emailLimit: 3,
  ipLimit: 3,
  windowMs: 60_000,
  lockoutMs: 120_000,
};

const silentLogger: LockoutLogger = { warn() {} };

async function failLogin(server: TestServer, email: string): Promise<number> {
  const response = await loginUser(server, email, "wrong-password");
  return response.status;
}

test("locks a normalized email after N failures and answers 429 + Retry-After", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const email = "lockout@example.test";
    await registerUser(server, email);
    assert.equal(await failLogin(server, email), 401);
    assert.equal(await failLogin(server, email), 401);
    // The attempt that crosses the limit is refused immediately.
    assert.equal(await failLogin(server, email), 429);

    const locked = await loginUser(server, email, TEST_PASSWORD);
    assert.equal(locked.status, 429);
    assert.equal((locked.body as unknown as { error: { code: string } }).error.code, "account_locked");
    const retryAfter = Number(locked.headers.get("retry-after"));
    assert.ok(retryAfter > 0 && retryAfter <= 120, `retry-after was ${retryAfter}`);
  } finally {
    await server.close();
  }
});

test("case, whitespace and Unicode spelling cannot bypass the email bucket", async () => {
  const server = await startTestServer({ loginLockout: LOCKOUT });
  try {
    const email = "josé@example.test";
    await registerUser(server, email);
    // The same address spelled differently: upper case, padded, and NFD.
    assert.equal(await failLogin(server, email.toUpperCase()), 401);
    assert.equal(await failLogin(server, `  ${email}  `), 401);
    assert.equal(await failLogin(server, email.normalize("NFD")), 429);

    const locked = await loginUser(server, email, TEST_PASSWORD);
    assert.equal(locked.status, 429);
  } finally {
    await server.close();
  }
});

test("a successful login resets the email bucket", async () => {
  const server = await startTestServer({ loginLockout: { ...LOCKOUT, ipLimit: 99 } });
  try {
    const email = "reset@example.test";
    await registerUser(server, email);
    assert.equal(await failLogin(server, email), 401);
    assert.equal(await failLogin(server, email), 401);
    const ok = await loginUser(server, email, TEST_PASSWORD);
    assert.equal(ok.status, 200);

    // Budget starts again at zero: two more failures still answer 401.
    assert.equal(await failLogin(server, email), 401);
    assert.equal(await failLogin(server, email), 401);
  } finally {
    await server.close();
  }
});

test("the lockout survives a restart on the same SQLite file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-lockout-"));
  const dbPath = join(dir, "restart.sqlite");
  try {
    const first = await startTestServer({ dbPath, loginLockout: LOCKOUT });
    const email = "restart@example.test";
    await registerUser(first, email);
    assert.equal(await failLogin(first, email), 401);
    assert.equal(await failLogin(first, email), 401);
    await first.close();

    // Fresh app, fresh in-memory map, same file: the third failure crosses the
    // persisted limit and the next attempt is refused.
    const second = await startTestServer({ dbPath, loginLockout: LOCKOUT });
    try {
      assert.equal(await failLogin(second, email), 429);
      const locked = await loginUser(second, email, TEST_PASSWORD);
      assert.equal(locked.status, 429);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the IP bucket locks even when every attempt names a different email", async () => {
  const server = await startTestServer({
    loginLockout: { ...LOCKOUT, emailLimit: 99, ipLimit: 3 },
  });
  try {
    const real = "ip-real@example.test";
    await registerUser(server, real);
    assert.equal(await failLogin(server, "ghost-1@example.test"), 401);
    assert.equal(await failLogin(server, "ghost-2@example.test"), 401);
    assert.equal(await failLogin(server, "ghost-3@example.test"), 429);

    const locked = await loginUser(server, real, TEST_PASSWORD);
    assert.equal(locked.status, 429);
  } finally {
    await server.close();
  }
});

test("a store read failure refuses the attempt instead of granting a fresh budget", () => {
  const lockout = new LoginLockout(LOCKOUT, {
    store: {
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
    logger: silentLogger,
  });
  const verdict = lockout.check(emailLockoutKey("failclosed@example.test"), 1_000);
  assert.equal(verdict.locked, true);
  assert.equal(verdict.reason, "store_unavailable");
  assert.equal(lockout.check(ipLockoutKey("127.0.0.1"), 1_000).locked, true);
});

test("a store write failure still enforces the in-memory lockout", () => {
  const lockout = new LoginLockout(LOCKOUT, {
    store: {
      load: () => null,
      save() {
        throw new Error("store down");
      },
      clear() {},
    },
    logger: silentLogger,
  });
  const key = emailLockoutKey("memory@example.test");
  assert.equal(lockout.recordFailure(key, 2, 1_000).locked, false);
  const second = lockout.recordFailure(key, 2, 1_001);
  assert.equal(second.locked, true);
  assert.equal(lockout.check(key, 1_002).locked, true);
});

test("the window expiring clears the row and allows attempts again", () => {
  const lockout = new LoginLockout(
    { ...LOCKOUT, emailLimit: 1, windowMs: 1_000, lockoutMs: 500 },
    { logger: silentLogger },
  );
  const key = emailLockoutKey("window@example.test");
  assert.equal(lockout.recordFailure(key, 1, 10_000).locked, true);
  // Lockout still active one millisecond later.
  assert.equal(lockout.check(key, 10_001).locked, true);
  // Window and lockout both elapsed.
  assert.equal(lockout.check(key, 12_000).locked, false);
});

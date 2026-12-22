import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { api, cookieHeader, cookieValue, startTestServer, type TestServer } from "./support.ts";
import { TEST_PASSWORD, loginUser, registerUser, type UserDto } from "./auth-helpers.ts";

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

function cookieNamed(setCookie: string[], name: string): string | undefined {
  return setCookie.find((header) => header.split(";")[0]?.startsWith(`${name}=`));
}

test("register returns the user, a CSRF token and both cookies", async () => {
  const email = "Ada@Example.COM";
  const result = await api<{ user: UserDto; csrfToken: string; expiresAt: string }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/register",
    { body: { email, password: TEST_PASSWORD, name: "Ada Lovelace" } },
  );

  assert.equal(result.status, 201);
  assert.equal(result.body.user.email, "ada@example.com");
  assert.equal(result.body.user.name, "Ada Lovelace");
  assert.ok(!JSON.stringify(result.body.user).includes("passwordHash"));
  assert.ok(result.body.csrfToken.length >= 32);
  assert.ok(Date.parse(result.body.expiresAt) > Date.now());

  const sessionCookie = cookieNamed(result.setCookie, "dirgha_session");
  const csrfCookie = cookieNamed(result.setCookie, "dirgha_csrf");
  assert.ok(sessionCookie, "session cookie missing");
  assert.ok(csrfCookie, "csrf cookie missing");
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.match(sessionCookie, /Path=\//);
  assert.match(sessionCookie, /Max-Age=\d+/);
  assert.doesNotMatch(csrfCookie, /HttpOnly/);
  assert.equal(cookieValue(result.setCookie, "dirgha_csrf"), result.body.csrfToken);
});

test("register rejects a password shorter than 10 characters", async () => {
  const result = await api(server.baseUrl, "POST", "/api/v1/auth/register", {
    body: { email: "short@example.com", password: "ninechars" },
  });
  assert.equal(result.status, 400);
  assert.equal(server.repo.userByEmail("short@example.com"), undefined);
});

test("register rejects an invalid email and a duplicate email", async () => {
  const invalid = await api(server.baseUrl, "POST", "/api/v1/auth/register", {
    body: { email: "no-domain-dot@localhost", password: TEST_PASSWORD },
  });
  assert.equal(invalid.status, 400);
  const doubleAt = await api(server.baseUrl, "POST", "/api/v1/auth/register", {
    body: { email: "a@@example.com", password: TEST_PASSWORD },
  });
  assert.equal(doubleAt.status, 400);

  await registerUser(server, "duplicate@example.com");
  const duplicate = await api(server.baseUrl, "POST", "/api/v1/auth/register", {
    body: { email: "DUPLICATE@example.com", password: TEST_PASSWORD },
  });
  assert.equal(duplicate.status, 409);
  assert.equal((duplicate.body as { error: { code: string } }).error.code, "conflict");
});

test("login succeeds, issues a session and records last_login_at", async () => {
  const email = "login@example.com";
  const registered = await registerUser(server, email);
  assert.ok(registered.user.lastLoginAt, "register should record the first login");
  server.repo.markUserLogin(registered.user.id, "2020-01-01T00:00:00.000Z");

  const result = await loginUser(server, email);
  assert.equal(result.status, 200);
  assert.ok(result.body.csrfToken.length >= 32);
  assert.notEqual(result.body.user.lastLoginAt, "2020-01-01T00:00:00.000Z");
  assert.equal(server.repo.userById(registered.user.id)?.lastLoginAt, result.body.user.lastLoginAt);

  const me = await api<{ user: UserDto }>(server.baseUrl, "GET", "/api/v1/auth/me", {
    cookie: cookieHeader(result.setCookie),
  });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, email);
});

test("a wrong password and an unknown email both return 401 invalid_credentials", async () => {
  const email = "wrongpass@example.com";
  await registerUser(server, email);

  const wrongPassword = await loginUser(server, email, "definitely-not-it");
  const unknownEmail = await loginUser(server, "ghost@example.com");

  for (const result of [wrongPassword, unknownEmail]) {
    assert.equal(result.status, 401);
  }
  const wrongBody = wrongPassword.body as unknown as { error: { code: string; message: string } };
  const ghostBody = unknownEmail.body as unknown as { error: { code: string; message: string } };
  assert.equal(wrongBody.error.code, "invalid_credentials");
  assert.equal(ghostBody.error.code, "invalid_credentials");
  assert.equal(wrongBody.error.message, ghostBody.error.message);
});

test("login locks an email after 5 failed attempts and answers 429 with Retry-After", async () => {
  const email = "bruteforce@example.com";
  await registerUser(server, email);

  // The default durable email lockout allows 5 failures; the crossing attempt is
  // refused immediately with 429 + Retry-After.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await loginUser(server, email, `wrong-password-${attempt}`);
    assert.equal(result.status, 401);
  }
  const locked = await loginUser(server, email, "wrong-password-5");
  assert.equal(locked.status, 429);
  assert.equal((locked.body as unknown as { error: { code: string } }).error.code, "account_locked");
  const retryAfter = Number(locked.headers.get("retry-after"));
  assert.ok(retryAfter > 0, `expected Retry-After, got ${locked.headers.get("retry-after")}`);
  const stillLocked = await loginUser(server, email);
  assert.equal(stillLocked.status, 429);
});

test("auth/me requires a credential and lists the caller's workspaces", async () => {
  const anonymous = await api(server.baseUrl, "GET", "/api/v1/auth/me");
  assert.equal(anonymous.status, 401);

  const session = await registerUser(server, "me@example.com");
  const me = await api<{ user: UserDto; workspaces: unknown[] }>(server.baseUrl, "GET", "/api/v1/auth/me", {
    cookie: session.cookie,
  });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, session.user.id);
  assert.deepEqual(me.body.workspaces, []);
});

test("logout requires CSRF, revokes the session and clears both cookies", async () => {
  const session = await registerUser(server, "logout@example.com");

  const withoutCsrf = await api(server.baseUrl, "POST", "/api/v1/auth/logout", { cookie: session.cookie });
  assert.equal(withoutCsrf.status, 403);

  const logout = await api(server.baseUrl, "POST", "/api/v1/auth/logout", {
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(logout.status, 204);
  assert.equal(logout.setCookie.length, 2);
  for (const header of logout.setCookie) assert.match(header, /Max-Age=0/);

  const me = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie: session.cookie });
  assert.equal(me.status, 401);
});

test("password hashes are scrypt and the plaintext never reaches the database file", async () => {
  const password = "Zebra-Monologue-42-Unique";
  const email = "hashcheck@example.com";
  await registerUser(server, email, { password });

  const stored = server.repo.userByEmail(email)?.passwordHash;
  assert.ok(stored, "user row missing");
  assert.ok(stored.startsWith("scrypt$"), `unexpected hash format: ${stored}`);
  const parts = stored.split("$");
  assert.equal(parts.length, 6);
  assert.equal(parts[1], "16384");
  assert.equal(parts[2], "8");
  assert.equal(parts[3], "1");
  assert.equal(Buffer.from(parts[4] as string, "base64").length, 16);
  assert.equal(Buffer.from(parts[5] as string, "base64").length, 64);

  const dbPath = server.config.dbPath;
  const contents = [dbPath, `${dbPath}-wal`]
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path))
    .reduce<Buffer>((all, next) => Buffer.concat([all, next]), Buffer.alloc(0));
  assert.ok(!contents.includes(Buffer.from(password, "utf8")), "plaintext password found in the database file");
});

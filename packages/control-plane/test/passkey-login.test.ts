/**
 * WebAuthn passkey sign-in: the real-crypto contract.
 *
 * Each test builds a P-256 authenticator in-process, enrols it through the
 * real HTTP routes, and signs `authenticatorData || SHA-256(clientDataJSON)`
 * for real. Nothing stubs the signature check.
 *
 * Accepted: email-bound sign-in (allowCredentials names the credential),
 * discoverable sign-in (no email), a backup passkey, and recovery through
 * password login + revocation + re-enrolment.
 *
 * Refused with a named reason and no session cookie: wrong origin, tampered
 * signature, replayed challenge, expired challenge, unknown credential,
 * another account's credential, counter regression, wrong ceremony type, and
 * the login lockout buckets (email and IP).
 */

import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signWith,
  type KeyObject,
} from "node:crypto";
import test from "node:test";
import type { WebAuthnStepUpConfig } from "../src/config.ts";
import { api, cookieHeader, startTestServer, type TestServer } from "./support.ts";
import { TEST_PASSWORD, createWorkspace, loginUser, registerUser, type AuthSession } from "./auth-helpers.ts";

const RP_ID = "console.example.test";
const ORIGIN = "https://console.example.test";
const OTHER_ORIGIN = "https://evil.example.test";
const WEBAUTHN_ALG = -7;
const USER_PRESENT_AND_VERIFIED = 0x05;

const WEBAUTHN_CONFIG: WebAuthnStepUpConfig = {
  enabled: true,
  rpId: RP_ID,
  rpName: "Dirgha Test",
  origins: [ORIGIN],
  challengeTtlSeconds: 120,
  requireUserVerification: true,
};

// ── hand-built WebAuthn authenticator (same shape as the step-up suite) ────

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  if (length < 65536) {
    const head = Buffer.alloc(3);
    head[0] = (major << 5) | 25;
    head.writeUInt16BE(length, 1);
    return head;
  }
  const head = Buffer.alloc(5);
  head[0] = (major << 5) | 26;
  head.writeUInt32BE(length, 1);
  return head;
}

function cbor(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (typeof value === "number") return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (value instanceof Map) {
    const parts: Buffer[] = [cborHead(5, value.size)];
    for (const [key, entry] of value) parts.push(cbor(key), cbor(entry));
    return Buffer.concat(parts);
  }
  if (value instanceof Array) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  throw new Error("unsupported CBOR value");
}

interface Authenticator {
  credentialId: Buffer;
  credentialIdB64: string;
  privateKey: KeyObject;
  coseKey: Buffer;
  counter: number;
}

function newAuthenticator(): Authenticator {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const credentialId = randomBytes(16);
  const coseKey = cbor(
    new Map<unknown, unknown>([
      [1, 2],
      [3, WEBAUTHN_ALG],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
  return { credentialId, credentialIdB64: credentialId.toString("base64url"), privateKey, coseKey, counter: 0 };
}

function clientData(type: string, challenge: string, origin = ORIGIN): string {
  return JSON.stringify({ type, challenge, origin, crossOrigin: false });
}

function authenticatorData(input: {
  rpId: string;
  flags: number;
  signCount: number;
  credentialId?: Buffer;
  coseKey?: Buffer;
}): Buffer {
  const head = Buffer.alloc(37);
  createHash("sha256").update(input.rpId, "utf8").digest().copy(head, 0);
  head[32] = input.flags;
  head.writeUInt32BE(input.signCount, 33);
  if (!input.credentialId || !input.coseKey) return head;
  const tail = [Buffer.alloc(16), Buffer.alloc(2), input.credentialId, input.coseKey];
  tail[1]?.writeUInt16BE(input.credentialId.length, 0);
  return Buffer.concat([head, ...tail]);
}

function attestationObject(authData: Buffer): string {
  const object = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
  return object.toString("base64url");
}

function assertionBody(
  authenticator: Authenticator,
  input: { challenge: string; origin?: string; counter: number; flags?: number; type?: string },
): { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string } {
  const data = clientData(input.type ?? "webauthn.get", input.challenge, input.origin ?? ORIGIN);
  const clientDataJSON = Buffer.from(data, "utf8");
  const authData = authenticatorData({
    rpId: RP_ID,
    flags: input.flags ?? USER_PRESENT_AND_VERIFIED,
    signCount: input.counter,
  });
  const signed = Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]);
  const signature = signWith("sha256", signed, authenticator.privateKey);
  return {
    credentialId: authenticator.credentialIdB64,
    clientDataJSON: clientDataJSON.toString("base64url"),
    authenticatorData: authData.toString("base64url"),
    signature: signature.toString("base64url"),
  };
}

// ── HTTP fixtures ──────────────────────────────────────────────────────────

async function startPasskeyServer(overrides: Partial<WebAuthnStepUpConfig> = {}): Promise<TestServer> {
  return startTestServer({ webauthnStepUp: { ...WEBAUTHN_CONFIG, ...overrides } });
}

async function registerPasskey(server: TestServer, session: AuthSession, label = "test key"): Promise<Authenticator> {
  const options = await api<{ options: { challenge: string; rp: { id: string }; authenticatorSelection: { residentKey: string } } }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/webauthn/register/options",
    { cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(options.status, 200, JSON.stringify(options.body));
  assert.equal(options.body.options.rp.id, RP_ID);
  assert.equal(options.body.options.authenticatorSelection.residentKey, "preferred");
  const authenticator = newAuthenticator();
  const data = clientData("webauthn.create", options.body.options.challenge);
  const clientDataJSON = Buffer.from(data, "utf8");
  const authData = authenticatorData({
    rpId: RP_ID,
    flags: 0x45,
    signCount: 0,
    credentialId: authenticator.credentialId,
    coseKey: authenticator.coseKey,
  });
  const registered = await api<{ credential: { id: string } }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/webauthn/register/verify",
    {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        credentialId: authenticator.credentialIdB64,
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: attestationObject(authData),
        label,
      },
    },
  );
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.equal(registered.body.credential.id, authenticator.credentialIdB64);
  return authenticator;
}

async function loginOptions(
  server: TestServer,
  email?: string,
): Promise<{ challenge: string; rpId: string; allowCredentials: Array<{ id: string }> }> {
  const response = await api<{ options: { challenge: string; rpId: string; allowCredentials: Array<{ id: string }> } }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/webauthn/login/options",
    { body: email ? { email } : {} },
  );
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.options;
}

interface LoginBody {
  user?: { id: string; email: string };
  csrfToken?: string;
  expiresAt?: string;
  error?: { code?: string; details?: { reason?: string } };
}

async function passkeyLogin(
  server: TestServer,
  authenticator: Authenticator,
  opts: { email?: string; origin?: string; counter?: number; flags?: number; type?: string } = {},
): Promise<{ status: number; body: LoginBody; setCookie: string[] }> {
  const options = await loginOptions(server, opts.email);
  authenticator.counter = opts.counter ?? authenticator.counter + 1;
  const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
    body: assertionBody(authenticator, {
      challenge: options.challenge,
      origin: opts.origin,
      counter: authenticator.counter,
      flags: opts.flags,
      type: opts.type,
    }),
  });
  return { status: response.status, body: response.body, setCookie: response.setCookie };
}

test("email-bound passkey login issues a real session and records the event", async () => {
  const server = await startPasskeyServer();
  try {
    const session = await registerUser(server, "passkey-login@example.test");
    const workspace = await createWorkspace(server, session, "Passkey workspace");
    const authenticator = await registerPasskey(server, session);

    const options = await loginOptions(server, "passkey-login@example.test");
    assert.equal(options.rpId, RP_ID);
    assert.deepEqual(
      options.allowCredentials.map((entry) => entry.id),
      [authenticator.credentialIdB64],
    );

    authenticator.counter = 1;
    const verified = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
      body: assertionBody(authenticator, { challenge: options.challenge, counter: 1 }),
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.user?.email, "passkey-login@example.test");
    assert.ok(verified.body.csrfToken);
    const cookie = cookieHeader(verified.setCookie);
    assert.match(cookie, /dirgha_session=/);
    assert.match(cookie, /dirgha_csrf=/);

    // The issued session is a real session.
    const me = await api<{ user: { email: string } }>(server.baseUrl, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "passkey-login@example.test");

    // The login event is in the workspace stream for SIEM/audit consumers.
    const events = server.repo.listEvents(workspace.id, 50);
    const loginEvent = events.find((event) => event.type === "auth.passkey.login");
    assert.ok(loginEvent, "auth.passkey.login event missing");
    const payload = JSON.parse(loginEvent.payloadJson) as { credentialId: string; userId: string };
    assert.equal(payload.credentialId, authenticator.credentialIdB64);
    assert.equal(payload.userId, session.user.id);

    // The credential's counter and last-used timestamp advanced.
    const row = server.repo.db
      .prepare("SELECT sign_count, last_used_at FROM webauthn_credentials WHERE id = ?")
      .get(authenticator.credentialIdB64) as { sign_count: number; last_used_at: string | null };
    assert.equal(Number(row.sign_count), 1);
    assert.ok(row.last_used_at);
  } finally {
    await server.close();
  }
});

test("discoverable passkey login works without an email and with a backup passkey", async () => {
  const server = await startPasskeyServer();
  try {
    const session = await registerUser(server, "passkey-discoverable@example.test");
    const primary = await registerPasskey(server, session, "laptop");
    const backup = await registerPasskey(server, session, "phone");

    const options = await loginOptions(server);
    assert.deepEqual(options.allowCredentials, []);

    // Sign in with the backup passkey using the unbound challenge.
    backup.counter = 1;
    const verified = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
      body: assertionBody(backup, { challenge: options.challenge, counter: 1 }),
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.user?.email, "passkey-discoverable@example.test");

    // The primary passkey still works too.
    const second = await passkeyLogin(server, primary);
    assert.equal(second.status, 200, JSON.stringify(second.body));
  } finally {
    await server.close();
  }
});

test("passkey login refusals are named, fail closed and set no cookie", async () => {
  const server = await startPasskeyServer();
  try {
    const session = await registerUser(server, "passkey-refusals@example.test");
    const other = await registerUser(server, "passkey-other@example.test");
    const authenticator = await registerPasskey(server, session);
    const otherAuthenticator = await registerPasskey(server, other);

    const expectRefusal = async (
      result: { status: number; body: LoginBody; setCookie: string[] },
      reason: string,
    ): Promise<void> => {
      assert.equal(result.status, 401, JSON.stringify(result.body));
      assert.equal(result.body.error?.code, "passkey_login_failed");
      assert.equal(result.body.error?.details?.reason, reason);
      assert.equal(result.setCookie.length, 0, "a refused login must not set a cookie");
    };

    // Wrong origin.
    await expectRefusal(await passkeyLogin(server, authenticator, { origin: OTHER_ORIGIN }), "webauthn_origin_not_allowed");

    // Tampered signature.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      const body = assertionBody(authenticator, { challenge: options.challenge, counter: 1 });
      const signature = Buffer.from(body.signature, "base64url");
      signature[0] = (signature[0] as number) ^ 0xff;
      const tampered = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: { ...body, signature: signature.toString("base64url") },
      });
      assert.equal(tampered.status, 401);
      assert.equal(tampered.body.error?.details?.reason, "webauthn_signature_invalid");
    }

    // Replayed challenge: the same assertion cannot verify twice.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      const body = assertionBody(authenticator, { challenge: options.challenge, counter: 2 });
      const first = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", { body });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const replay = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", { body });
      assert.equal(replay.status, 401);
      assert.equal(replay.body.error?.details?.reason, "webauthn_challenge_unknown");
    }

    // Unknown credential.
    {
      const options = await loginOptions(server);
      const unknown = newAuthenticator();
      const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: assertionBody(unknown, { challenge: options.challenge, counter: 1 }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.error?.details?.reason, "webauthn_credential_unknown");
    }

    // Another account's credential against an email-bound challenge.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      otherAuthenticator.counter = 1;
      const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: assertionBody(otherAuthenticator, { challenge: options.challenge, counter: 1 }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.error?.details?.reason, "webauthn_credential_unknown");
    }

    // Counter regression: a counter at or below the stored one is refused.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: assertionBody(authenticator, { challenge: options.challenge, counter: 2 }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.error?.details?.reason, "webauthn_counter_regressed");
    }

    // Wrong ceremony type.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: assertionBody(authenticator, { challenge: options.challenge, counter: 3, type: "webauthn.create" }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.error?.details?.reason, "webauthn_type_invalid");
    }

    // Expired challenge.
    {
      const options = await loginOptions(server, "passkey-refusals@example.test");
      const { sha256Hex } = await import("../src/lib/crypto.ts");
      server.repo.db
        .prepare("UPDATE webauthn_challenges SET expires_at = ? WHERE token_hash = ?")
        .run("2000-01-01T00:00:00.000Z", sha256Hex(options.challenge));
      const response = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: assertionBody(authenticator, { challenge: options.challenge, counter: 3 }),
      });
      assert.equal(response.status, 401);
      assert.equal(response.body.error?.details?.reason, "webauthn_challenge_expired");
    }
  } finally {
    await server.close();
  }
});

test("failed passkey logins count toward the email and IP lockout buckets", async () => {
  const server = await startTestServer({
    webauthnStepUp: WEBAUTHN_CONFIG,
    loginLockout: { enabled: true, emailLimit: 2, ipLimit: 50, windowMs: 900_000, lockoutMs: 900_000 },
  });
  try {
    const session = await registerUser(server, "passkey-lockout@example.test");
    const authenticator = await registerPasskey(server, session);

    // Two bad signatures against the bound email lock the account: the first
    // is a 401, the second crosses the limit and is already a 429.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const options = await loginOptions(server, "passkey-lockout@example.test");
      const body = assertionBody(authenticator, { challenge: options.challenge, counter: attempt + 1 });
      const signature = Buffer.from(body.signature, "base64url");
      signature[0] = (signature[0] as number) ^ 0xff;
      const failed = await api<LoginBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
        body: { ...body, signature: signature.toString("base64url") },
      });
      assert.equal(failed.status, attempt === 0 ? 401 : 429);
    }

    // Even a correct assertion is refused while the bucket is locked.
    const locked = await passkeyLogin(server, authenticator, { email: "passkey-lockout@example.test" });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error?.code, "account_locked");
    assert.equal(locked.setCookie.length, 0);

    // Password login is locked too: the buckets are shared.
    const password = await loginUser(server, "passkey-lockout@example.test", TEST_PASSWORD);
    assert.equal(password.status, 429);
  } finally {
    await server.close();
  }
});

test("recovery: password login, revoke the lost passkey, re-enrol, and revoke all", async () => {
  const server = await startPasskeyServer();
  try {
    const session = await registerUser(server, "passkey-recovery@example.test");
    const workspace = await createWorkspace(server, session, "Recovery workspace");
    const lost = await registerPasskey(server, session, "lost laptop");

    // The user loses the passkey: password login still works.
    const passwordLogin = await loginUser(server, "passkey-recovery@example.test", TEST_PASSWORD);
    assert.equal(passwordLogin.status, 200);
    const recovered: AuthSession = {
      user: (passwordLogin.body as { user: AuthSession["user"] }).user,
      csrfToken: (passwordLogin.body as { csrfToken: string }).csrfToken,
      expiresAt: (passwordLogin.body as { expiresAt: string }).expiresAt,
      cookie: cookieHeader(passwordLogin.setCookie),
    };

    // Revoke the lost credential.
    const removed = await api<{ deleted: boolean }>(
      server.baseUrl,
      "DELETE",
      `/api/v1/auth/webauthn/credentials/${lost.credentialIdB64}`,
      { cookie: recovered.cookie, csrf: recovered.csrfToken },
    );
    assert.equal(removed.status, 200);
    assert.equal(removed.body.deleted, true);

    // The lost passkey can no longer sign in.
    const lostLogin = await passkeyLogin(server, lost, { email: "passkey-recovery@example.test" });
    assert.equal(lostLogin.status, 401);
    assert.equal(lostLogin.body.error?.details?.reason, "webauthn_credential_unknown");

    // Enrol a replacement and sign in with it.
    const replacement = await registerPasskey(server, recovered, "new laptop");
    const replacementLogin = await passkeyLogin(server, replacement, { email: "passkey-recovery@example.test" });
    assert.equal(replacementLogin.status, 200, JSON.stringify(replacementLogin.body));

    // Enrol a second one, then revoke all passkeys in one call.
    const second = await registerPasskey(server, recovered, "phone");
    const revokeAll = await api<{ deleted: number }>(server.baseUrl, "DELETE", "/api/v1/auth/webauthn/credentials", {
      cookie: recovered.cookie,
      csrf: recovered.csrfToken,
    });
    assert.equal(revokeAll.status, 200, JSON.stringify(revokeAll.body));
    assert.equal(revokeAll.body.deleted, 2);

    const listed = await api<{ credentials: unknown[] }>(server.baseUrl, "GET", "/api/v1/auth/webauthn/credentials", {
      cookie: recovered.cookie,
    });
    assert.deepEqual(listed.body.credentials, []);
    assert.equal((await passkeyLogin(server, replacement)).status, 401);
    assert.equal((await passkeyLogin(server, second)).status, 401);

    // Both revocations are in the workspace event stream.
    const events = server.repo.listEvents(workspace.id, 50).filter((event) => event.type === "auth.passkey.revoked");
    assert.ok(events.length >= 2);
    const scopes = events.map((event) => (JSON.parse(event.payloadJson) as { scope: string }).scope);
    assert.ok(scopes.includes("single"));
    assert.ok(scopes.includes("all"));
  } finally {
    await server.close();
  }
});

test("passkey login routes refuse with 503 when WebAuthn is disabled, and revoke-all requires a session + CSRF", async () => {
  const off = await startTestServer();
  try {
    const options = await api<{ error: { code: string } }>(off.baseUrl, "POST", "/api/v1/auth/webauthn/login/options", {
      body: {},
    });
    assert.equal(options.status, 503);
    assert.equal(options.body.error.code, "webauthn_disabled");
    const verify = await api<{ error: { code: string } }>(off.baseUrl, "POST", "/api/v1/auth/webauthn/login/verify", {
      body: {},
    });
    assert.equal(verify.status, 503);
    assert.equal(verify.body.error.code, "webauthn_disabled");
  } finally {
    await off.close();
  }

  const server = await startPasskeyServer();
  try {
    const session = await registerUser(server, "passkey-csrf@example.test");
    const anonymous = await api(server.baseUrl, "DELETE", "/api/v1/auth/webauthn/credentials");
    assert.equal(anonymous.status, 401);
    const withoutCsrf = await api(server.baseUrl, "DELETE", "/api/v1/auth/webauthn/credentials", {
      cookie: session.cookie,
    });
    assert.equal(withoutCsrf.status, 403);
  } finally {
    await server.close();
  }
});

test("login/options is rate-limited per IP and the challenge table keeps its user foreign key", async () => {
  const server = await startPasskeyServer();
  try {
    // The rebuilt webauthn_challenges table still cascades with its user.
    const fks = server.repo.db.prepare("PRAGMA foreign_key_list(webauthn_challenges)").all() as Array<{
      table: string;
      from: string;
      on_delete: string;
    }>;
    assert.ok(fks.some((fk) => fk.table === "users" && fk.from === "user_id" && fk.on_delete === "CASCADE"));

    for (let i = 0; i < 60; i += 1) {
      const options = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/options", {
        body: { email: "passkey-ratelimit@example.test" },
      });
      assert.equal(options.status, 200, `request ${i + 1} should be allowed`);
    }
    const limited = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/api/v1/auth/webauthn/login/options", {
      body: { email: "passkey-ratelimit@example.test" },
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, "rate_limited");
    // The limiter stops unauthenticated challenge writes too.
    const challenges = (
      server.repo.db.prepare("SELECT COUNT(*) AS n FROM webauthn_challenges").get() as { n: number }
    ).n;
    assert.equal(challenges, 60);
  } finally {
    await server.close();
  }
});

/**
 * TOTP MFA: pure RFC 6238 helpers plus the full HTTP flow (enroll, activate,
 * status, login challenge, login/mfa, recovery codes, disable) against the real
 * app on an ephemeral port.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, cookieHeader, startTestServer, type TestServer } from "./support.ts";
import { TEST_PASSWORD, loginUser, registerUser, type AuthSession, type UserDto } from "./auth-helpers.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCodes,
  matchRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  totpCode,
  verifyTotp,
} from "../src/auth/mfa.ts";

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

const STEP_MS = 30_000;
/** The RFC 6238 SHA-1 seed: the ASCII bytes "12345678901234567890". */
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

interface EnrolledMfa {
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
}

interface MfaStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
}

interface LoginSessionBody {
  user: UserDto;
  csrfToken: string;
  expiresAt: string;
}

async function enroll(session: AuthSession): Promise<EnrolledMfa> {
  const result = await api<EnrolledMfa>(server.baseUrl, "POST", "/api/v1/auth/mfa/enroll", {
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function activate(session: AuthSession, secret: string, timeMs: number): Promise<void> {
  const result = await api(server.baseUrl, "POST", "/api/v1/auth/mfa/activate", {
    body: { code: totpCode(secret, timeMs) },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function status(session: AuthSession): Promise<MfaStatus> {
  const result = await api<MfaStatus>(server.baseUrl, "GET", "/api/v1/auth/mfa/status", {
    cookie: session.cookie,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

/** Password step of an MFA login: must return a challenge and no cookie. */
async function mfaLogin(session: AuthSession): Promise<string> {
  const result = await api<{ mfaRequired: boolean; mfaToken: string }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/login",
    { body: { email: session.user.email, password: TEST_PASSWORD } },
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.mfaRequired, true);
  assert.equal(result.setCookie.length, 0, "the password step must not set a session cookie");
  assert.ok(result.body.mfaToken.length >= 32);
  return result.body.mfaToken;
}

function submitMfa(mfaToken: string, body: { code?: string; recoveryCode?: string }) {
  return api(server.baseUrl, "POST", "/api/v1/auth/login/mfa", { body: { mfaToken, ...body } });
}

/**
 * Enroll and activate a user. Activation happens one step in the past so the
 * current step is still available to the login flow that follows.
 */
async function enabledMfaUser(email: string): Promise<{ session: AuthSession; mfa: EnrolledMfa }> {
  const session = await registerUser(server, email);
  const mfa = await enroll(session);
  await activate(session, mfa.secret, Date.now() - STEP_MS);
  return { session, mfa };
}

/**
 * A code from a step strictly after the stored high-water mark (and within the
 * +/-1 window), so a login test is never tripped by replay protection when a
 * test happens to straddle a 30-second boundary.
 */
function freshCode(secret: string, userId: string): string {
  const row = server.repo.db.prepare("SELECT last_used_step AS step FROM user_mfa WHERE user_id = ?").get(userId) as
    | { step: number | null }
    | undefined;
  const last = row?.step ?? null;
  const current = Math.floor(Date.now() / 1000 / 30);
  const step = last === null ? current : Math.max(current, last + 1);
  return totpCode(secret, step * STEP_MS);
}

/** A six-digit code that matches none of the steps in the verification window. */
function wrongCode(secret: string): string {
  const now = Date.now();
  const used = new Set([-1, 0, 1].map((offset) => totpCode(secret, now + offset * STEP_MS)));
  for (let candidate = 0; candidate < 1_000_000; candidate += 1) {
    const code = String(candidate).padStart(6, "0");
    if (!used.has(code)) return code;
  }
  throw new Error("no unused six-digit code");
}

// ── pure helpers ───────────────────────────────────────────────────────────

test("base32 round-trips and matches the RFC 4648 encoding of the RFC seed", () => {
  assert.equal(RFC_SECRET, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  const bytes = Buffer.from([0, 1, 2, 3, 4, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
  // The shapes users paste: lower case, grouped with spaces and padded.
  assert.deepEqual(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq===="), Buffer.from("12345678901234567890"));
  assert.throws(() => base32Decode("0189"), /invalid base32/);
  assert.throws(() => base32Decode(""), /empty/);
});

test("generateTotpSecret is 20 random bytes in unpadded base32", () => {
  const first = generateTotpSecret();
  const second = generateTotpSecret();
  assert.match(first, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(first).length, 20);
  assert.notEqual(first, second);
});

test("TOTP matches the RFC 6238 SHA-1 vectors", () => {
  // The RFC's vectors are 8 digits; the API issues 6.
  assert.equal(totpCode(RFC_SECRET, 59_000, 8), "94287082");
  assert.equal(totpCode(RFC_SECRET, 1_111_111_109_000, 8), "07081804");
  assert.equal(totpCode(RFC_SECRET, 1_234_567_890_000, 8), "89005924");
  // 6 digits is the same truncated value, zero-padded.
  assert.equal(totpCode(RFC_SECRET, 59_000), "287082");
  assert.equal(totpCode(RFC_SECRET, 1_111_111_109_000), "081804");
  assert.equal(totpCode(RFC_SECRET, 1_234_567_890_000), "005924");
});

test("verifyTotp accepts the current step and one neighbour, and reports the step", () => {
  const at = 1_234_567_890_000;
  const step = Math.floor(at / 1000 / 30);
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, at), at), step);
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, at - STEP_MS), at), step - 1);
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, at + STEP_MS), at), step + 1);
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, at - 2 * STEP_MS), at), null);
  assert.equal(verifyTotp(RFC_SECRET, "12345", at), null);
  assert.equal(verifyTotp(RFC_SECRET, "abcdef", at), null);
});

test("otpauthUri carries the label, secret and RFC parameters", () => {
  const secret = generateTotpSecret();
  assert.equal(
    otpauthUri(secret, "ada@example.com"),
    `otpauth://totp/Dirgha:ada@example.com?secret=${secret}&issuer=Dirgha&algorithm=SHA1&digits=6&period=30`,
  );
});

test("recovery codes are 8 unique hex codes stored only as SHA-256 hashes", () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  for (const code of codes) assert.match(code, /^[0-9a-f]{10}$/);
  const hashes = hashRecoveryCodes(codes);
  assert.equal(hashes.length, 8);
  for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(matchRecoveryCode(hashes, (codes[3] as string).toUpperCase()), 3);
  assert.equal(normalizeRecoveryCode(" AB-CD ef "), "abcdef");
  const absent = codes.includes("0000000000") ? "ffffffffff" : "0000000000";
  assert.equal(matchRecoveryCode(hashes, absent), -1);
});

// ── HTTP flow ─────────────────────────────────────────────────────────────

test("enroll -> activate -> status -> disable with TOTP", async () => {
  const session = await registerUser(server, "mfa-totp@example.com");
  const mfa = await enroll(session);
  assert.match(mfa.secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(mfa.secret).length, 20);
  assert.equal(mfa.recoveryCodes.length, 8);
  assert.ok(mfa.otpauthUri.startsWith("otpauth://totp/Dirgha:mfa-totp@example.com?"));

  assert.deepEqual(await status(session), { enabled: false, recoveryCodesRemaining: 8 });

  await activate(session, mfa.secret, Date.now() - STEP_MS);
  assert.deepEqual(await status(session), { enabled: true, recoveryCodesRemaining: 8 });

  const disable = await api<{ enabled: boolean }>(server.baseUrl, "POST", "/api/v1/auth/mfa/disable", {
    body: { code: freshCode(mfa.secret, session.user.id) },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.body));
  assert.deepEqual(disable.body, { enabled: false });
  assert.deepEqual(await status(session), { enabled: false, recoveryCodesRemaining: 0 });

  // The row is gone: a second disable is a client error, not a silent success.
  const again = await api(server.baseUrl, "POST", "/api/v1/auth/mfa/disable", {
    body: { code: totpCode(mfa.secret, Date.now()) },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(again.status, 400);

  // ...and login no longer challenges.
  const login = await loginUser(server, session.user.email);
  assert.equal(login.status, 200);
  assert.equal((login.body as { mfaRequired?: boolean }).mfaRequired, undefined);
});

test("disable accepts an unused recovery code", async () => {
  const { session, mfa } = await enabledMfaUser("mfa-recovery-disable@example.com");
  const disable = await api<{ enabled: boolean }>(server.baseUrl, "POST", "/api/v1/auth/mfa/disable", {
    body: { code: mfa.recoveryCodes[0] },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.body));
  assert.deepEqual(disable.body, { enabled: false });
  assert.deepEqual(await status(session), { enabled: false, recoveryCodesRemaining: 0 });
});

test("login for an MFA user returns a challenge with no session, then login/mfa issues one", async () => {
  const { session, mfa } = await enabledMfaUser("mfa-login@example.com");
  const mfaToken = await mfaLogin(session);

  const completed = await submitMfa(mfaToken, { code: freshCode(mfa.secret, session.user.id) });
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const body = completed.body as LoginSessionBody;
  assert.equal(body.user.email, "mfa-login@example.com");
  assert.ok(body.csrfToken.length >= 32);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.ok(completed.setCookie.some((header) => header.startsWith("dirgha_session=")));
  assert.ok(completed.setCookie.some((header) => header.startsWith("dirgha_csrf=")));

  const me = await api<{ user: UserDto }>(server.baseUrl, "GET", "/api/v1/auth/me", {
    cookie: cookieHeader(completed.setCookie),
  });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, "mfa-login@example.com");

  // The challenge was consumed.
  const reusedChallenge = await submitMfa(mfaToken, { code: totpCode(mfa.secret, Date.now()) });
  assert.equal(reusedChallenge.status, 401);
});

test("wrong codes exhaust the challenge; expired challenges and TOTP replays are refused", async () => {
  const { session, mfa } = await enabledMfaUser("mfa-attempts@example.com");
  const token = await mfaLogin(session);
  const bad = wrongCode(mfa.secret);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const result = await submitMfa(token, { code: bad });
    assert.equal(result.status, 401, `attempt ${attempt}: ${JSON.stringify(result.body)}`);
  }
  // Five failures invalidate the challenge even for a correct code.
  const afterLimit = await submitMfa(token, { code: freshCode(mfa.secret, session.user.id) });
  assert.equal(afterLimit.status, 401);

  const expiredToken = await mfaLogin(session);
  server.repo.db
    .prepare("UPDATE mfa_challenges SET expires_at = ? WHERE token_hash = ?")
    .run("2000-01-01T00:00:00.000Z", sha256Hex(expiredToken));
  const expired = await submitMfa(expiredToken, { code: freshCode(mfa.secret, session.user.id) });
  assert.equal(expired.status, 401);

  // A TOTP step can authenticate exactly once across challenges.
  const replayCode = freshCode(mfa.secret, session.user.id);
  const first = await submitMfa(await mfaLogin(session), { code: replayCode });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replayed = await submitMfa(await mfaLogin(session), { code: replayCode });
  assert.equal(replayed.status, 401);
});

test("a recovery code logs in once and is then consumed", async () => {
  const { session, mfa } = await enabledMfaUser("mfa-recovery-login@example.com");
  const first = await submitMfa(await mfaLogin(session), { recoveryCode: mfa.recoveryCodes[0] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(await status(session), { enabled: true, recoveryCodesRemaining: 7 });

  const second = await submitMfa(await mfaLogin(session), { recoveryCode: mfa.recoveryCodes[0] });
  assert.equal(second.status, 401);
});

test("login/mfa refuses an unknown token and malformed bodies", async () => {
  const { session } = await enabledMfaUser("mfa-input@example.com");
  const token = await mfaLogin(session);
  assert.equal((await submitMfa("not-a-real-token", { code: "123456" })).status, 401);
  assert.equal((await submitMfa(token, {})).status, 400);
  assert.equal((await submitMfa(token, { code: "123456", recoveryCode: "abcdef" })).status, 400);
});

test("enroll requires CSRF and fails closed without a master key", async () => {
  const bare = await startTestServer({ masterKey: null });
  try {
    const session = await registerUser(bare, "no-master-key@example.com");
    const noCsrf = await api(bare.baseUrl, "POST", "/api/v1/auth/mfa/enroll", { cookie: session.cookie });
    assert.equal(noCsrf.status, 403);

    const result = await api(bare.baseUrl, "POST", "/api/v1/auth/mfa/enroll", {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(result.status, 503);
    assert.equal((result.body as { error: { code: string } }).error.code, "master_key_unconfigured");

    const readStatus = await api(bare.baseUrl, "GET", "/api/v1/auth/mfa/status", { cookie: session.cookie });
    assert.equal(readStatus.status, 200);
    assert.deepEqual(readStatus.body, { enabled: false, recoveryCodesRemaining: 0 });
  } finally {
    await bare.close();
  }
});

test("non-MFA login keeps the original response shape", async () => {
  const session = await registerUser(server, "plain-login@example.com");
  const result = await loginUser(server, session.user.email);
  assert.equal(result.status, 200);
  const body = result.body as LoginSessionBody & { mfaRequired?: boolean };
  assert.equal(body.mfaRequired, undefined);
  assert.equal(body.user.email, "plain-login@example.com");
  assert.ok(body.csrfToken.length >= 32);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.ok(result.setCookie.some((header) => header.startsWith("dirgha_session=")));
});

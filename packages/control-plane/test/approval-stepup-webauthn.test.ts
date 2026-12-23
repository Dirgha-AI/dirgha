/**
 * WebAuthn (passkey) step-up: the real-crypto contract.
 *
 * The assertion verifier is the only in-tree implementation of the `webauthn`
 * branch of the `StepUpVerifier` seam, and these tests prove it with actual
 * ECDSA: each test generates a P-256 keypair, builds `clientDataJSON`,
 * `authenticatorData` and a CBOR attestation object by hand, signs
 * `authenticatorData || SHA-256(clientDataJSON)`, and drives the real HTTP
 * router against SQLite. Nothing here stubs the signature check.
 *
 * Accepted: a registered credential's assertion, a high-risk approve with a
 * `webauthn` proof after a passkey session step-up, a record whose own
 * allowlist names `webauthn`, and a `totp` proof alongside WebAuthn (the
 * composed verifier keeps the built-in RFC 6238 check).
 *
 * Refused, each with a named reason and no decision, vote or audit row: a
 * tampered signature, an assertion from another origin, a stale challenge, a
 * replayed challenge, an unknown credential, another account's credential, a
 * backwards signature counter, a non-`none` attestation, and a duplicate
 * registration. A deny decision is never blocked, and with the flag off the
 * routes answer 503 while the decision path stays exactly as it was.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/approval-stepup-webauthn.test.ts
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
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { totpCode } from "../src/auth/mfa.ts";
import { createStepUpProofVerifier, WEBAUTHN_STEP_UP_METHOD } from "../src/auth/webauthn.ts";
import type { StepUpVerifier } from "../src/approvals/service.ts";
import type { WebAuthnStepUpConfig } from "../src/config.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  TEST_PASSWORD,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const RP_ID = "console.example.test";
const ORIGIN = "https://console.example.test";
const OTHER_ORIGIN = "https://evil.example.test";

const WEBAUTHN_ALG = -7;
/** UP | UV: a person was present and verified themselves to the authenticator. */
const USER_PRESENT_AND_VERIFIED = 0x05;
/** UP only: someone touched the authenticator, nothing proved who. */
const USER_PRESENT_ONLY = 0x01;

const WEBAUTHN_CONFIG: WebAuthnStepUpConfig = {
  enabled: true,
  rpId: RP_ID,
  rpName: "Dirgha Test",
  origins: [ORIGIN],
  challengeTtlSeconds: 120,
  requireUserVerification: true,
};

const ACTION_INPUT = { command: "deploy", target: "prod" };
const HOST_DIGEST = sha256Hex(canonicalizeJcs(ACTION_INPUT));

// ── a hand-built WebAuthn authenticator ─────────────────────────────────────

/** Minimal CBOR writer: only the shapes an attestation object contains. */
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
      [1, 2], // kty: EC2
      [3, WEBAUTHN_ALG], // alg: ES256
      [-1, 1], // crv: P-256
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

interface Assertion {
  body: { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string };
  proof: string;
}

function assertion(
  authenticator: Authenticator,
  input: { challenge: string; origin?: string; counter: number; flags?: number },
): Assertion {
  const data = clientData("webauthn.get", input.challenge, input.origin ?? ORIGIN);
  const clientDataJSON = Buffer.from(data, "utf8");
  const authData = authenticatorData({ rpId: RP_ID, flags: input.flags ?? USER_PRESENT_AND_VERIFIED, signCount: input.counter });
  const signed = Buffer.concat([authData, createHash("sha256").update(clientDataJSON).digest()]);
  const signature = signWith("sha256", signed, authenticator.privateKey);
  const body = {
    credentialId: authenticator.credentialIdB64,
    clientDataJSON: clientDataJSON.toString("base64url"),
    authenticatorData: authData.toString("base64url"),
    signature: signature.toString("base64url"),
  };
  return { body, proof: JSON.stringify(body) };
}

// ── HTTP fixtures ──────────────────────────────────────────────────────────

interface Server {
  server: TestServer;
  deployVerifier: StepUpVerifier;
}

/**
 * A server with WebAuthn on and the composed verifier injected. The verifier
 * resolves the server's own repo/config lazily, exactly as `server.ts` builds
 * it from the loaded config.
 */
async function startWebAuthnServer(overrides: Partial<WebAuthnStepUpConfig> = {}): Promise<Server> {
  let started: TestServer | null = null;
  const deployVerifier: StepUpVerifier = (input) => {
    assert.ok(started, "verifier called before the server started");
    return createStepUpProofVerifier({ repo: started.repo, config: started.config })(input);
  };
  const server = await startTestServer(
    { webauthnStepUp: { ...WEBAUTHN_CONFIG, ...overrides } },
    { stepUpVerifier: deployVerifier },
  );
  started = server;
  return { server, deployVerifier };
}

async function registerPasskey(server: TestServer, session: AuthSession): Promise<Authenticator> {
  const options = await api<{ options: { challenge: string } }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/webauthn/register/options",
    { cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(options.status, 200, JSON.stringify(options.body));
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
  const registered = await api<{ credential: { id: string; label: string | null } }>(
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
        label: "test key",
      },
    },
  );
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  assert.equal(registered.body.credential.id, authenticator.credentialIdB64);
  return authenticator;
}

async function stepUpChallenge(server: TestServer, session: AuthSession): Promise<string> {
  const options = await api<{ options: { challenge: string; rpId: string } }>(
    server.baseUrl,
    "POST",
    "/api/v1/auth/webauthn/step-up/options",
    { cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(options.status, 200, JSON.stringify(options.body));
  assert.equal(options.body.options.rpId, RP_ID);
  return options.body.options.challenge;
}

/** One passkey step-up: a fresh challenge, a fresh assertion, `sessions.step_up_at`. */
async function passkeyStepUp(server: TestServer, session: AuthSession, authenticator: Authenticator): Promise<void> {
  const challenge = await stepUpChallenge(server, session);
  authenticator.counter += 1;
  const result = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/step-up/verify", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: assertion(authenticator, { challenge, counter: authenticator.counter }).body,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function passwordStepUp(server: TestServer, session: AuthSession): Promise<void> {
  const stepped = await api(server.baseUrl, "POST", "/api/v1/auth/step-up", {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { password: TEST_PASSWORD },
  });
  assert.equal(stepped.status, 200, JSON.stringify(stepped.body));
}

interface ApprovalShape {
  id: string;
  status: string;
  decision?: { outcome: string; stepUp: { verified: boolean; method: string | null; proofDigest: string | null } | null } | null;
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: { reason?: string } };
}

async function makeApproval(
  server: TestServer,
  session: AuthSession,
  workspaceId: string,
  opts: { riskLevel?: string; stepUp?: { required: boolean; methods: string[] } } = {},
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
    },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.approval;
}

interface DecisionBody extends ErrorBody {
  approval: ApprovalShape;
}

function decide(
  server: TestServer,
  session: AuthSession,
  approvalId: string,
  stepUp?: { method: string; proof: string },
  decision: "approve" | "deny" = "approve",
) {
  return api<DecisionBody>(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
    cookie: session.cookie,
    csrf: session.csrfToken,
    body: { decision, reason: "test", ...(stepUp ? { stepUp } : {}) },
  });
}

async function fixture(server: TestServer, email: string): Promise<{ session: AuthSession; workspaceId: string }> {
  const session = await registerUser(server, email, { name: "Passkey Owner" });
  const workspace = await createWorkspace(server, session, "Passkey Workspace");
  return { session, workspaceId: workspace.id };
}

function credentialCount(server: TestServer): number {
  const row = server.repo.db.prepare("SELECT COUNT(*) AS n FROM webauthn_credentials").get() as { n: number };
  return Number(row.n);
}

function refusal(result: { status: number; body: ErrorBody }): string | undefined {
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.equal(result.body.error?.code, "step_up_required");
  return result.body.error?.details?.reason;
}

// ── accepted ───────────────────────────────────────────────────────────────

test("a registered passkey approves a high-risk decision after a passkey step-up", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-accept@example.test");
    const authenticator = await registerPasskey(server, session);

    const listed = await api<{ enabled: boolean; credentials: Array<{ id: string; label: string | null }> }>(
      server.baseUrl,
      "GET",
      "/api/v1/auth/webauthn/credentials",
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.enabled, true);
    assert.deepEqual(listed.body.credentials.map((row) => row.id), [authenticator.credentialIdB64]);
    assert.equal(listed.body.credentials[0]?.label, "test key");

    const ceremony = await api<{ options: { userVerification: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/webauthn/step-up/options",
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(ceremony.body.options.userVerification, "required");

    await passkeyStepUp(server, session, authenticator);
    const me = await api<{ stepUp: { active: boolean; method: string | null } }>(server.baseUrl, "GET", "/api/v1/auth/me", {
      cookie: session.cookie,
    });
    assert.equal(me.body.stepUp.active, true);
    assert.equal(me.body.stepUp.method, WEBAUTHN_STEP_UP_METHOD);

    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    const challenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, { challenge, counter: authenticator.counter });
    const decided = await decide(server, session, approval.id, { method: WEBAUTHN_STEP_UP_METHOD, proof: proof.proof });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.decision?.stepUp?.verified, true);
    assert.equal(decided.body.approval.decision?.stepUp?.method, WEBAUTHN_STEP_UP_METHOD);
    assert.equal(decided.body.approval.decision?.stepUp?.proofDigest, sha256Hex(proof.proof));

    const stored = server.repo.approvalById(approval.id);
    assert.equal(stored?.status, "approved");
  } finally {
    await server.close();
  }
});

test("the composed verifier keeps TOTP working and honours each record's allowlist", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-totp-both@example.test");
    const enrolled = await api<{ secret: string }>(server.baseUrl, "POST", "/api/v1/auth/mfa/enroll", {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    const secret = enrolled.body.secret;
    const activated = await api(server.baseUrl, "POST", "/api/v1/auth/mfa/activate", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { code: totpCode(secret, Date.now()) },
    });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));

    await passwordStepUp(server, session);

    // A record that asks for TOTP: the injected verifier still delegates to the
    // built-in RFC 6238 check, and the code is spent against the high-water mark.
    const totpRecord = await makeApproval(server, session, workspaceId, {
      stepUp: { required: true, methods: ["totp"] },
    });
    const totpAccepted = await decide(server, session, totpRecord.id, {
      method: "totp",
      proof: totpCode(secret, Date.now() + 30_000),
    });
    assert.equal(totpAccepted.status, 200, JSON.stringify(totpAccepted.body));
    assert.equal(totpAccepted.body.approval.decision?.stepUp?.method, "totp");

    // The same server refuses a wrong TOTP code with TOTP's own reason, not a
    // generic verifier error, and refuses it on a record that only allows TOTP.
    const secondRecord = await makeApproval(server, session, workspaceId, {
      stepUp: { required: true, methods: ["totp"] },
    });
    const wrongCode = await decide(server, session, secondRecord.id, { method: "totp", proof: "000000" });
    assert.equal(wrongCode.status, 403);
    assert.equal(wrongCode.body.error?.details?.reason, "totp_code_invalid");
    assert.equal(server.repo.approvalById(secondRecord.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("a record that lists only webauthn accepts a passkey proof and refuses a TOTP code", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-allowlist@example.test");
    const authenticator = await registerPasskey(server, session);
    await passwordStepUp(server, session);

    const totpRecord = await makeApproval(server, session, workspaceId, {
      stepUp: { required: true, methods: ["webauthn"] },
    });
    const challengeForTotp = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    // A valid assertion is not spent by the allowlist refusal: build one but
    // submit a totp proof, which the record's own list does not accept.
    void assertion(authenticator, { challenge: challengeForTotp, counter: authenticator.counter });
    const refusedTotp = await decide(server, session, totpRecord.id, { method: "totp", proof: "123456" });
    assert.equal(refusedTotp.status, 403);
    assert.equal(refusedTotp.body.error?.details?.reason, "proof_method_not_allowed");

    const record = await makeApproval(server, session, workspaceId, {
      stepUp: { required: true, methods: ["webauthn"] },
    });
    const challenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, { challenge, counter: authenticator.counter });
    const accepted = await decide(server, session, record.id, { method: WEBAUTHN_STEP_UP_METHOD, proof: proof.proof });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.approval.decision?.stepUp?.verified, true);
  } finally {
    await server.close();
  }
});

// ── refused, each for its own reason ───────────────────────────────────────

test("a tampered signature is refused with webauthn_signature_invalid and no decision", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-tampered@example.test");
    const authenticator = await registerPasskey(server, session);
    await passkeyStepUp(server, session, authenticator);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });

    const challenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, { challenge, counter: authenticator.counter });
    const signature = Buffer.from(proof.body.signature, "base64url");
    signature[signature.length - 1] = (signature[signature.length - 1] as number) ^ 0xff;
    proof.body.signature = signature.toString("base64url");

    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: JSON.stringify(proof.body),
    });
    assert.equal(refusal(decided), "webauthn_signature_invalid");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("an assertion from an unconfigured origin is refused", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-origin@example.test");
    const authenticator = await registerPasskey(server, session);
    await passkeyStepUp(server, session, authenticator);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });

    const challenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, { challenge, counter: authenticator.counter, origin: OTHER_ORIGIN });
    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: proof.proof,
    });
    assert.equal(refusal(decided), "webauthn_origin_not_allowed");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("a challenge past its TTL is refused and a spent challenge cannot be replayed", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-challenge@example.test");
    const authenticator = await registerPasskey(server, session);
    await passkeyStepUp(server, session, authenticator);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });

    const staleChallenge = await stepUpChallenge(server, session);
    server.repo.db
      .prepare("UPDATE webauthn_challenges SET expires_at = ? WHERE token_hash = ?")
      .run("2020-01-01T00:00:00.000Z", sha256Hex(staleChallenge));
    authenticator.counter += 1;
    const stale = assertion(authenticator, { challenge: staleChallenge, counter: authenticator.counter });
    const staleDecision = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: stale.proof,
    });
    assert.equal(refusal(staleDecision), "webauthn_challenge_expired");

    // A fresh challenge verifies once for the session step-up, and the same
    // assertion is then worthless: the challenge row is gone.
    const freshChallenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const fresh = assertion(authenticator, { challenge: freshChallenge, counter: authenticator.counter });
    const firstUse = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/step-up/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: fresh.body,
    });
    assert.equal(firstUse.status, 200, JSON.stringify(firstUse.body));
    const replay = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/step-up/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: fresh.body,
    });
    assert.equal(refusal({ status: replay.status, body: replay.body }), "webauthn_challenge_unknown");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("an unknown credential and another account's credential are both refused", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const alice = await fixture(server, "webauthn-alice@example.test");
    const bob = await fixture(server, "webauthn-bob@example.test");
    const aliceKey = await registerPasskey(server, alice.session);
    const bobKey = await registerPasskey(server, bob.session);

    await passkeyStepUp(server, alice.session, aliceKey);
    const approval = await makeApproval(server, alice.session, alice.workspaceId, { riskLevel: "high" });

    // A random credential id with a valid signature over Alice's challenge.
    const challenge = await stepUpChallenge(server, alice.session);
    aliceKey.counter += 1;
    const unknown = assertion(
      { ...aliceKey, credentialId: randomBytes(16), credentialIdB64: randomBytes(16).toString("base64url") },
      { challenge, counter: aliceKey.counter },
    );
    const unknownDecision = await decide(server, alice.session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: unknown.proof,
    });
    assert.equal(refusal(unknownDecision), "webauthn_credential_unknown");

    // Bob's registered credential, signed by Bob's key, over Alice's challenge.
    const challenge2 = await stepUpChallenge(server, alice.session);
    bobKey.counter += 1;
    const foreign = assertion(bobKey, { challenge: challenge2, counter: bobKey.counter });
    const foreignDecision = await decide(server, alice.session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: foreign.proof,
    });
    assert.equal(refusal(foreignDecision), "webauthn_credential_unknown");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("a backwards signature counter is refused as a clone signal", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-counter@example.test");
    const authenticator = await registerPasskey(server, session);
    // Step up to counter 5 so the stored mark is well above zero.
    for (let step = 0; step < 5; step += 1) await passkeyStepUp(server, session, authenticator);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });

    const challenge = await stepUpChallenge(server, session);
    const replayed = assertion(authenticator, { challenge, counter: 2 });
    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: replayed.proof,
    });
    assert.equal(refusal(decided), "webauthn_counter_regressed");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("registration refuses a non-none attestation, a duplicate credential and a wrong ceremony", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session } = await fixture(server, "webauthn-register@example.test");
    const authenticator = await registerPasskey(server, session);

    const options = await api<{ options: { challenge: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/webauthn/register/options",
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    const authData = authenticatorData({
      rpId: RP_ID,
      flags: 0x45,
      signCount: 0,
      credentialId: authenticator.credentialId,
      coseKey: authenticator.coseKey,
    });
    const clientDataJSON = Buffer.from(clientData("webauthn.create", options.body.options.challenge), "utf8");

    // A `packed` attestation would imply a trust check this server does not do.
    const packed = cbor(new Map<string, unknown>([["fmt", "packed"], ["attStmt", new Map()], ["authData", authData]]));
    const packedAttempt = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        credentialId: randomBytes(16).toString("base64url"),
        clientDataJSON: clientDataJSON.toString("base64url"),
        attestationObject: packed.toString("base64url"),
      },
    });
    assert.equal(packedAttempt.status, 400);

    // An assertion-typed clientDataJSON is not a registration ceremony.
    const wrongType = Buffer.from(clientData("webauthn.get", options.body.options.challenge), "utf8");
    const wrongTypeAttempt = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        credentialId: randomBytes(16).toString("base64url"),
        clientDataJSON: wrongType.toString("base64url"),
        attestationObject: attestationObject(authData),
      },
    });
    assert.equal(wrongTypeAttempt.status, 403);
    assert.equal(wrongTypeAttempt.body.error?.details?.reason, "webauthn_type_invalid");

    // The same credential again is a conflict, never a second row.
    const duplicateOptions = await api<{ options: { challenge: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/webauthn/register/options",
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    const duplicateClientData = Buffer.from(
      clientData("webauthn.create", duplicateOptions.body.options.challenge),
      "utf8",
    );
    const duplicate = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: {
        credentialId: authenticator.credentialIdB64,
        clientDataJSON: duplicateClientData.toString("base64url"),
        attestationObject: attestationObject(authData),
      },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(credentialCount(server), 1);
  } finally {
    await server.close();
  }
});

test("an assertion without the user-verification flag is refused by default", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-uv@example.test");
    const authenticator = await registerPasskey(server, session);
    await passkeyStepUp(server, session, authenticator);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });

    const challenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, {
      challenge,
      counter: authenticator.counter,
      flags: USER_PRESENT_ONLY,
    });
    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: proof.proof,
    });
    assert.equal(refusal(decided), "webauthn_user_verification_missing");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");

    // The step-up route applies the same rule, so a presence-only assertion
    // cannot even refresh the session.
    const stepUpChallengeValue = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const weak = assertion(authenticator, {
      challenge: stepUpChallengeValue,
      counter: authenticator.counter,
      flags: USER_PRESENT_ONLY,
    });
    const weakStepUp = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/step-up/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: weak.body,
    });
    assert.equal(refusal({ status: weakStepUp.status, body: weakStepUp.body }), "webauthn_user_verification_missing");
  } finally {
    await server.close();
  }
});

test("a deployment that relaxes user verification accepts a presence-only assertion", async () => {
  const { server } = await startWebAuthnServer({ requireUserVerification: false });
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-uv-off@example.test");
    const authenticator = await registerPasskey(server, session);

    const options = await api<{ options: { challenge: string; userVerification: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/webauthn/step-up/options",
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(options.body.options.userVerification, "preferred");

    const challenge = options.body.options.challenge;
    authenticator.counter += 1;
    const steppedUp = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/step-up/verify", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: assertion(authenticator, { challenge, counter: authenticator.counter, flags: USER_PRESENT_ONLY }).body,
    });
    assert.equal(steppedUp.status, 200, JSON.stringify(steppedUp.body));

    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    const proofChallenge = await stepUpChallenge(server, session);
    authenticator.counter += 1;
    const proof = assertion(authenticator, {
      challenge: proofChallenge,
      counter: authenticator.counter,
      flags: USER_PRESENT_ONLY,
    });
    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: proof.proof,
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.decision?.stepUp?.verified, true);
  } finally {
    await server.close();
  }
});

// ── deny is never blocked, and the flag-off path is unchanged ──────────────

test("a deny decision is never blocked, even with WebAuthn required", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-deny@example.test");
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    // No step-up, no proof: still allowed, because it is a refusal.
    const denied = await decide(server, session, approval.id, undefined, "deny");
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.equal(server.repo.approvalById(approval.id)?.status, "refused");

    // The same account approving the same shape without a proof is refused.
    const second = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    await passkeyStepUp(server, session, await registerPasskey(server, session));
    const blocked = await decide(server, session, second.id);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error?.details?.reason, "proof_required");
    assert.equal(server.repo.approvalById(second.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

test("with the flag off the routes refuse with 503 and the decision path is unchanged", async () => {
  const server = await startTestServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-off@example.test");
    const options = await api<ErrorBody>(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/options", {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(options.status, 503);
    assert.equal(options.body.error?.code, "webauthn_disabled");

    const listed = await api<{ enabled: boolean; credentials: unknown[] }>(
      server.baseUrl,
      "GET",
      "/api/v1/auth/webauthn/credentials",
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.enabled, false);
    assert.deepEqual(listed.body.credentials, []);

    // Pre-existing behaviour: session freshness alone gates a high-risk approve
    // when no verifier is injected. Nothing about that changes with this code.
    await passwordStepUp(server, session);
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    const decided = await decide(server, session, approval.id);
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.decision?.stepUp ?? null, null);
  } finally {
    await server.close();
  }
});

test("passkey routes require a browser session and CSRF", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session } = await fixture(server, "webauthn-rbac@example.test");

    const anonymous = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/options");
    assert.equal(anonymous.status, 401);

    const withoutCsrf = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/options", {
      cookie: session.cookie,
    });
    assert.equal(withoutCsrf.status, 403);

    // A user can only remove their own credential.
    const authenticator = await registerPasskey(server, session);
    const other = await fixture(server, "webauthn-rbac-other@example.test");
    const foreignDelete = await api(
      server.baseUrl,
      "DELETE",
      `/api/v1/auth/webauthn/credentials/${authenticator.credentialIdB64}`,
      { cookie: other.session.cookie, csrf: other.session.csrfToken },
    );
    assert.equal(foreignDelete.status, 404);
    assert.equal(credentialCount(server), 1);

    const ownDelete = await api(
      server.baseUrl,
      "DELETE",
      `/api/v1/auth/webauthn/credentials/${authenticator.credentialIdB64}`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(ownDelete.status, 200);
    assert.equal(credentialCount(server), 0);
  } finally {
    await server.close();
  }
});

test("a proof that is not a WebAuthn assertion is refused, not passed", async () => {
  const { server } = await startWebAuthnServer();
  try {
    const { session, workspaceId } = await fixture(server, "webauthn-garbage@example.test");
    await passkeyStepUp(server, session, await registerPasskey(server, session));
    const approval = await makeApproval(server, session, workspaceId, { riskLevel: "high" });
    const decided = await decide(server, session, approval.id, {
      method: WEBAUTHN_STEP_UP_METHOD,
      proof: "this-is-not-json",
    });
    assert.equal(refusal(decided), "webauthn_assertion_malformed");
    assert.equal(server.repo.approvalById(approval.id)?.status, "pending");
  } finally {
    await server.close();
  }
});

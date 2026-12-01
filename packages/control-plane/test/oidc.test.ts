/**
 * Generic OIDC relying party.
 *
 * A local HTTP server stands in for the identity provider — discovery, JWKS and
 * token endpoint over real sockets, with ID tokens signed by a throwaway RSA
 * key — so the whole flow runs through the real verification code: discovery
 * caching, PKCE, nonce, signature, issuer, audience, expiry, email verification,
 * group-to-role mapping and back-channel logout.
 */

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { OidcConfig } from "../src/auth/oidc-config.ts";
import { parseRoleMap, loadOidcConfig, oidcEnabled } from "../src/auth/oidc-config.ts";
import { api, cookieValue, startTestServer, type TestServer } from "./support.ts";
import { registerUser, type AuthSession } from "./auth-helpers.ts";

const CLIENT_ID = "dirgha-console";
const CLIENT_SECRET = "test-client-secret-not-a-real-credential";
const CALLBACK_PATH = "/api/auth/callback/oidc";

interface TestKey {
  kid: string;
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
}

function makeKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { kid, privateKey, publicJwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

function signJwt(payload: Record<string, unknown>, key: TestKey): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createSign("RSA-SHA256").update(`${header}.${body}`).sign(key.privateKey).toString("base64url");
  return `${header}.${body}.${signature}`;
}

interface StubIdp {
  baseUrl: string;
  issuer: string;
  discoveryFetches: number;
  jwksFetches: number;
  tokenRequests: Array<Record<string, string>>;
  tokenAuthorization: Array<string | undefined>;
  publishedKeys: TestKey[];
  signingKey: TestKey;
  /** The nonce the start route sent, echoed into the ID token. */
  pendingNonce: string | null;
  /** Claims merged over the defaults the token endpoint fills in. */
  claims: Record<string, unknown>;
  backchannelLogout: boolean;
  tokenAuthMethods: string[];
  /** When set, the discovery document claims this issuer instead of the real one. */
  advertisedIssuer: string | null;
  close(): Promise<void>;
}

async function startStubIdp(): Promise<StubIdp> {
  const initial = makeKey("key-1");
  const state: StubIdp = {
    baseUrl: "",
    issuer: "",
    discoveryFetches: 0,
    jwksFetches: 0,
    tokenRequests: [],
    tokenAuthorization: [],
    publishedKeys: [initial],
    signingKey: initial,
    pendingNonce: null,
    claims: {},
    backchannelLogout: true,
    tokenAuthMethods: ["client_secret_basic", "client_secret_post"],
    advertisedIssuer: null,
    async close() {},
  };

  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const base = state.baseUrl;

      if (url.pathname === "/realms/dirgha/.well-known/openid-configuration") {
        state.discoveryFetches += 1;
        json(res, 200, {
          issuer: state.advertisedIssuer ?? state.issuer,
          authorization_endpoint: `${base}/realms/dirgha/protocol/openid-connect/auth`,
          token_endpoint: `${base}/realms/dirgha/protocol/openid-connect/token`,
          jwks_uri: `${base}/realms/dirgha/protocol/openid-connect/certs`,
          userinfo_endpoint: `${base}/realms/dirgha/protocol/openid-connect/userinfo`,
          end_session_endpoint: `${base}/realms/dirgha/protocol/openid-connect/logout`,
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: state.tokenAuthMethods,
          scopes_supported: ["openid", "profile", "email"],
          backchannel_logout_supported: state.backchannelLogout,
          backchannel_logout_session_supported: state.backchannelLogout,
        });
        return;
      }

      if (url.pathname === "/realms/dirgha/protocol/openid-connect/certs") {
        state.jwksFetches += 1;
        json(res, 200, { keys: state.publishedKeys.map((key) => key.publicJwk) });
        return;
      }

      if (url.pathname === "/realms/dirgha/protocol/openid-connect/token" && req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        state.tokenRequests.push(Object.fromEntries(form.entries()));
        state.tokenAuthorization.push(
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        );
        const now = Math.floor(Date.now() / 1000);
        const claims: Record<string, unknown> = {
          iss: state.issuer,
          aud: CLIENT_ID,
          sub: "idp-user-1",
          iat: now,
          exp: now + 300,
          nonce: state.pendingNonce ?? undefined,
          email: "ada@example.com",
          email_verified: true,
          name: "Ada Lovelace",
          groups: ["dirgha-approvers"],
          ...state.claims,
        };
        json(res, 200, {
          access_token: "opaque-access-token",
          token_type: "Bearer",
          expires_in: 300,
          id_token: signJwt(claims, state.signingKey),
        });
        return;
      }

      json(res, 404, { error: "not_found", path: url.pathname });
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.issuer = `${state.baseUrl}/realms/dirgha`;
  state.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

function configuredOidc(issuer: string, overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuerUrl: issuer,
    discoveryUrl: null,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: null,
    scopes: "openid profile email",
    groupClaim: "groups",
    emailVerifiedClaim: "email_verified",
    roleMap: { "dirgha-approvers": "approver", "dirgha-admins": "admin" },
    defaultRole: "viewer",
    requiredGroups: [],
    workspaceSlug: null,
    discoveryTtlSeconds: 300,
    roleMapWarning: null,
    ...overrides,
  };
}

function unconfiguredOidc(): OidcConfig {
  return {
    ...configuredOidc("https://idp.invalid/realms/dirgha"),
    issuerUrl: null,
    clientId: null,
    clientSecret: null,
  };
}

async function navigate(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; location: string | null; setCookie: string[]; body: unknown }> {
  const response = await fetch(url, { redirect: "manual", headers });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return {
    status: response.status,
    location: response.headers.get("location"),
    setCookie: response.headers.getSetCookie?.() ?? [],
    body,
  };
}

interface Flow {
  state: string;
  nonce: string;
  cookie: string;
  location: string;
}

async function startFlow(server: TestServer): Promise<Flow> {
  const started = await navigate(`${server.baseUrl}/api/auth/oidc`);
  assert.equal(started.status, 303, `authorize start returned ${started.status}: ${JSON.stringify(started.body)}`);
  const location = started.location as string;
  const url = new URL(location);
  const state = url.searchParams.get("state");
  const nonce = url.searchParams.get("nonce");
  const cookie = cookieValue(started.setCookie, "dirgha_oauth");
  assert.ok(state, "authorize URL carries a state");
  assert.ok(nonce, "authorize URL carries a nonce");
  assert.equal(cookie, state, "the state cookie carries the same value as the state parameter");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.ok(url.searchParams.get("code_challenge"), "PKCE challenge is present");
  return { state: state as string, nonce: nonce as string, cookie: cookie as string, location };
}

function callbackUrl(server: TestServer, state: string, code = "idp-code-1"): string {
  return `${server.baseUrl}${CALLBACK_PATH}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

function errorCode(body: unknown): string | undefined {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as Record<string, unknown>).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(body: unknown): string {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  if (typeof error !== "object" || error === null) return "";
  const message = (error as Record<string, unknown>).message;
  return typeof message === "string" ? message : "";
}

/** Run a complete sign-in; the stub echoes whatever nonce the start route sent. */
async function signIn(server: TestServer, idp: StubIdp): Promise<{ status: number; body: unknown; setCookie: string[] }> {
  const flow = await startFlow(server);
  idp.pendingNonce = flow.nonce;
  const finished = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
  return { status: finished.status, body: finished.body, setCookie: finished.setCookie };
}

async function createWorkspaceFor(server: TestServer, owner: AuthSession, name: string, slug: string): Promise<string> {
  const created = await api<{ workspace: { id: string } }>(server.baseUrl, "POST", "/api/v1/workspaces", {
    body: { name },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(created.status, 201, `create workspace returned ${created.status}: ${JSON.stringify(created.body)}`);
  const id = created.body.workspace.id;
  // The API allocates a random slug suffix; SSO is configured with a fixed slug.
  server.repo.db.prepare("UPDATE workspaces SET slug = ? WHERE id = ?").run(slug, id);
  return id;
}

describe("oidc: discovery", () => {
  it("fetches the discovery document once and serves it from cache", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });

    const first = await signIn(server, idp);
    assert.equal(first.status, 303, `first sign-in returned ${first.status}: ${JSON.stringify(first.body)}`);
    assert.equal(idp.discoveryFetches, 1);
    const jwksAfterFirst = idp.jwksFetches;

    const second = await signIn(server, idp);
    assert.equal(second.status, 303, `second sign-in returned ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(idp.discoveryFetches, 1, "the second sign-in reused the cached discovery document");
    assert.equal(idp.jwksFetches, jwksAfterFirst, "the cached JWKS was reused too");

    await server.close();
    await idp.close();
  });

  it("refuses a discovery document that names a different issuer", async () => {
    const idp = await startStubIdp();
    idp.advertisedIssuer = "https://imposter.example/realms/dirgha";
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const started = await navigate(`${server.baseUrl}/api/auth/oidc`);
    assert.equal(started.status, 502);
    assert.equal(errorCode(started.body), "oidc_provider_unavailable");
    assert.match(errorMessage(started.body), /different issuer/i);
    await server.close();
    await idp.close();
  });

  it("reports the provider as available only when it is configured", async () => {
    const off = await startTestServer({ oidc: unconfiguredOidc() });
    const disabled = await api<{ oidc: boolean; password: boolean }>(off.baseUrl, "GET", "/api/v1/auth/providers");
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.oidc, false);
    assert.equal(disabled.body.password, true);

    const start = await navigate(`${off.baseUrl}/api/auth/oidc`);
    assert.equal(start.status, 404, "an unconfigured start route is not offered");
    await off.close();

    const idp = await startStubIdp();
    const on = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const enabled = await api<{ oidc: boolean }>(on.baseUrl, "GET", "/api/v1/auth/providers");
    assert.equal(enabled.body.oidc, true);
    await on.close();
    await idp.close();
  });
});

describe("oidc: state and nonce", () => {
  it("rejects a callback whose state does not match the browser cookie", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const flow = await startFlow(server);

    const mismatched = await navigate(callbackUrl(server, "not-the-state"), {
      cookie: `dirgha_oauth=${flow.cookie}`,
    });
    assert.equal(mismatched.status, 400);
    assert.match(errorMessage(mismatched.body), /state does not match/i);

    const noCookie = await navigate(callbackUrl(server, flow.state));
    assert.equal(noCookie.status, 400);

    assert.equal(idp.tokenRequests.length, 0, "no code was exchanged");
    assert.equal(server.repo.identityByProvider("oidc", `${idp.issuer}#idp-user-1`), undefined);

    await server.close();
    await idp.close();
  });

  it("consumes a state exactly once, so a replayed callback fails", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const flow = await startFlow(server);
    idp.pendingNonce = flow.nonce;

    const first = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
    assert.equal(first.status, 303, `first callback returned ${first.status}: ${JSON.stringify(first.body)}`);

    const replay = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
    assert.equal(replay.status, 400);
    assert.match(errorMessage(replay.body), /already used|unknown/i);
    assert.equal(idp.tokenRequests.length, 1, "the code was exchanged only once");

    await server.close();
    await idp.close();
  });

  it("rejects an ID token that does not echo the nonce", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const flow = await startFlow(server);
    idp.pendingNonce = "a-completely-different-nonce";

    const finished = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
    assert.equal(finished.status, 401);
    assert.equal(errorCode(finished.body), "oidc_token_invalid");
    assert.match(errorMessage(finished.body), /nonce/i);
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined, "no account was created");

    await server.close();
    await idp.close();
  });
});

describe("oidc: ID token verification", () => {
  it("rejects a token signed with a key that is not in the JWKS", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const flow = await startFlow(server);
    idp.pendingNonce = flow.nonce;
    // Same `kid` as the published key, different key material.
    idp.signingKey = makeKey("key-1");

    const finished = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
    assert.equal(finished.status, 401);
    assert.equal(errorCode(finished.body), "oidc_token_invalid");
    assert.match(errorMessage(finished.body), /signature/i);
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);

    await server.close();
    await idp.close();
  });

  it("rejects an expired ID token", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const flow = await startFlow(server);
    idp.pendingNonce = flow.nonce;
    idp.claims = { exp: Math.floor(Date.now() / 1000) - 600 };

    const finished = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
    assert.equal(finished.status, 401);
    assert.match(errorMessage(finished.body), /expired/i);
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);

    await server.close();
    await idp.close();
  });

  it("refreshes the JWKS once when a token names an unknown kid", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });

    const first = await signIn(server, idp);
    assert.equal(first.status, 303, `first sign-in returned ${first.status}: ${JSON.stringify(first.body)}`);
    const jwksBeforeRotation = idp.jwksFetches;

    const rotated = makeKey("key-2");
    idp.publishedKeys = [rotated];
    idp.signingKey = rotated;

    const second = await signIn(server, idp);
    assert.equal(second.status, 303, `rotated-key sign-in returned ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(idp.jwksFetches, jwksBeforeRotation + 1, "the unknown kid forced exactly one refetch");

    await server.close();
    await idp.close();
  });

  it("bounds forced JWKS refetches instead of looping on a bogus kid", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    // Warm the JWKS cache.
    const warm = await signIn(server, idp);
    assert.equal(warm.status, 303);
    const jwksAfterWarm = idp.jwksFetches;

    idp.signingKey = makeKey("bogus-kid");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const flow = await startFlow(server);
      idp.pendingNonce = flow.nonce;
      const finished = await navigate(callbackUrl(server, flow.state), { cookie: `dirgha_oauth=${flow.cookie}` });
      assert.equal(finished.status, 401, `attempt ${attempt} should be refused`);
    }
    const forced = idp.jwksFetches - jwksAfterWarm;
    assert.ok(forced >= 1 && forced <= 3, `forced refetches were ${forced}, expected 1 to 3`);

    await server.close();
    await idp.close();
  });

  it("refuses an unverified email with 403 and creates no account", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    idp.claims = { email_verified: false };

    const finished = await signIn(server, idp);
    assert.equal(finished.status, 403);
    assert.equal(errorCode(finished.body), "oauth_email_unverified");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined, "no account was created");
    assert.equal(server.repo.identityByProvider("oidc", `${idp.issuer}#idp-user-1`), undefined);

    await server.close();
    await idp.close();
  });

  it("accepts a provider-specific verification claim, and only when it is true", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { emailVerifiedClaim: "xms_edov" }),
    });

    idp.claims = { email_verified: undefined, xms_edov: false };
    const refused = await signIn(server, idp);
    assert.equal(refused.status, 403, "a false verification claim is refused");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);

    idp.claims = { email_verified: undefined, xms_edov: true };
    const accepted = await signIn(server, idp);
    assert.equal(accepted.status, 303, `sign-in returned ${accepted.status}: ${JSON.stringify(accepted.body)}`);

    await server.close();
    await idp.close();
  });

  it("verifies the signature before trusting any claim, so a forged email never links", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    await registerUser(server, "victim@example.com");
    idp.signingKey = makeKey("key-1");

    const finished = await signIn(server, idp);
    assert.equal(finished.status, 401);
    assert.equal(server.repo.identityByProvider("oidc", `${idp.issuer}#idp-user-1`), undefined);

    await server.close();
    await idp.close();
  });
});

describe("oidc: account linking and sessions", () => {
  it("links a verified email to an existing account and issues a working session", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const existing = await registerUser(server, "ada@example.com");

    const finished = await signIn(server, idp);
    assert.equal(finished.status, 303, `sign-in returned ${finished.status}: ${JSON.stringify(finished.body)}`);

    const identity = server.repo.identityByProvider("oidc", `${idp.issuer}#idp-user-1`);
    assert.ok(identity, "an oidc identity row was recorded");
    assert.equal(identity?.userId, existing.user.id, "the identity attached to the existing account");
    assert.equal(server.repo.userByEmail("ada@example.com")?.id, existing.user.id, "no duplicate user");

    const cookie = finished.setCookie.map((header) => header.split(";")[0]).join("; ");
    const me = await api<{ user: { email: string } }>(server.baseUrl, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "ada@example.com");

    await server.close();
    await idp.close();
  });

  it("creates an account for a new subject and links by verified email on later sign-ins", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });

    const first = await signIn(server, idp);
    assert.equal(first.status, 303);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user, "an account was created from the claims");
    assert.equal(user?.name, "Ada Lovelace");

    idp.claims = { sub: "idp-user-2", email: "ADA@example.com" };
    const second = await signIn(server, idp);
    assert.equal(second.status, 303, `second sign-in returned ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(server.repo.userByEmail("ada@example.com")?.id, user?.id, "the second subject joined the same account");
    assert.equal(
      server.repo.identityByProvider("oidc", `${idp.issuer}#idp-user-2`)?.userId,
      user?.id,
      "both identities point at one user",
    );

    await server.close();
    await idp.close();
  });
});

describe("oidc: group to role mapping", () => {
  it("applies the mapped role at sign-in and re-applies it when the groups change", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { workspaceSlug: "acme" }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    idp.claims = { groups: ["dirgha-approvers"] };
    const first = await signIn(server, idp);
    assert.equal(first.status, 303, `sign-in returned ${first.status}: ${JSON.stringify(first.body)}`);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "approver", "mapped group gave approver");

    idp.claims = { groups: ["dirgha-admins", "dirgha-approvers"] };
    const second = await signIn(server, idp);
    assert.equal(second.status, 303);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "admin", "the higher-ranked group wins");

    idp.claims = { groups: ["unmapped-group"] };
    const third = await signIn(server, idp);
    assert.equal(third.status, 303);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "viewer", "the mapping was re-applied as the default");

    await server.close();
    await idp.close();
  });

  it("gives the default role, never admin, when no group matches", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { workspaceSlug: "acme" }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    idp.claims = { groups: ["something-else"] };
    const finished = await signIn(server, idp);
    assert.equal(finished.status, 303, `sign-in returned ${finished.status}: ${JSON.stringify(finished.body)}`);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "viewer");

    await server.close();
    await idp.close();
  });

  it("removes SSO-owned access when a user leaves every required group", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, {
        workspaceSlug: "acme",
        requiredGroups: ["dirgha-approvers", "dirgha-admins"],
      }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    idp.claims = { groups: ["dirgha-admins"] };
    assert.equal((await signIn(server, idp)).status, 303);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "admin");

    idp.claims = { groups: ["unmapped-group"] };
    assert.equal((await signIn(server, idp)).status, 303);
    assert.equal(server.repo.memberRole(workspaceId, user.id), undefined);
    assert.equal(server.repo.listWorkspacesForUser(user.id).length, 0);

    await server.close();
    await idp.close();
  });

  it("reads the configured group claim, including a space-delimited string", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { workspaceSlug: "acme", groupClaim: "roles", roleMap: { engineer: "approver" } }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    idp.claims = { roles: "viewer engineer" };
    const finished = await signIn(server, idp);
    assert.equal(finished.status, 303, `sign-in returned ${finished.status}: ${JSON.stringify(finished.body)}`);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "approver");

    await server.close();
    await idp.close();
  });

  it("never overwrites a membership a human set by hand", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { workspaceSlug: "acme" }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    idp.claims = { groups: ["dirgha-approvers"] };
    assert.equal((await signIn(server, idp)).status, 303);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);

    // An admin promotes them out of band; SSO must not undo that.
    server.repo.addMember({ workspaceId, userId: user.id, role: "admin", createdAt: new Date().toISOString() });
    idp.claims = { groups: ["unmapped-group"] };
    assert.equal((await signIn(server, idp)).status, 303);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "admin", "the manual role survived the sign-in");

    await server.close();
    await idp.close();
  });

  it("refuses a start when OIDC_WORKSPACE names no workspace", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({
      oidc: configuredOidc(idp.issuer, { workspaceSlug: "does-not-exist" }),
    });
    const finished = await signIn(server, idp);
    assert.equal(finished.status, 409);
    assert.equal(errorCode(finished.body), "oidc_workspace_missing");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);

    await server.close();
    await idp.close();
  });
});

describe("oidc: back-channel logout", () => {
  async function postLogout(server: TestServer, token: string): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`${server.baseUrl}/api/auth/backchannel/oidc`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: token }).toString(),
    });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }

  function logoutToken(idp: StubIdp, overrides: Record<string, unknown> = {}): string {
    return signJwt(
      {
        iss: idp.issuer,
        aud: CLIENT_ID,
        sub: "idp-user-1",
        iat: Math.floor(Date.now() / 1000),
        jti: `jti-${Math.random().toString(36).slice(2)}`,
        events: { "http://schemas.openid.net/event/backchannel-logout": {} },
        ...overrides,
      },
      idp.signingKey,
    );
  }

  it("revokes the mapped session and records the event", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });

    const finished = await signIn(server, idp);
    assert.equal(finished.status, 303, `sign-in returned ${finished.status}: ${JSON.stringify(finished.body)}`);
    const cookie = finished.setCookie.map((header) => header.split(";")[0]).join("; ");
    const before = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(before.status, 200, "the session works before the logout");

    const token = logoutToken(idp);
    const loggedOut = await postLogout(server, token);
    assert.equal(loggedOut.status, 200);

    const after = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(after.status, 401, "the session is gone after the back-channel logout");

    const recorded = server.repo.oidcLogoutsForSubject(idp.issuer, `${idp.issuer}#idp-user-1`);
    assert.equal(recorded.length, 1, "the logout event was recorded");
    assert.equal(recorded[0]?.revokedSessions, 1);

    // A replay of the same logout token is accepted (2xx), recorded once, and must NOT revoke a fresh session.
    const relogin = await signIn(server, idp);
    assert.equal(relogin.status, 303);
    const freshCookie = relogin.setCookie.map((header) => header.split(";")[0]).join("; ");

    const replay = await postLogout(server, token);
    assert.equal(replay.status, 200);
    assert.equal(server.repo.oidcLogoutsForSubject(idp.issuer, `${idp.issuer}#idp-user-1`).length, 1);

    const freshMe = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie: freshCookie });
    assert.equal(freshMe.status, 200, "replayed jti must not revoke sessions minted after the first logout");

    await server.close();
    await idp.close();
  });

  it("rejects a logout token that is not signed by the provider", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const forged = signJwt(
      {
        iss: idp.issuer,
        aud: CLIENT_ID,
        sub: "idp-user-1",
        iat: Math.floor(Date.now() / 1000),
        jti: "jti-forged",
        events: { "http://schemas.openid.net/event/backchannel-logout": {} },
      },
      makeKey("key-1"),
    );
    const result = await postLogout(server, forged);
    assert.equal(result.status, 401);
    assert.equal(errorCode(result.body), "oidc_token_invalid");

    await server.close();
    await idp.close();
  });

  it("rejects a logout token that carries a nonce", async () => {
    const idp = await startStubIdp();
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const result = await postLogout(server, logoutToken(idp, { nonce: "nope" }));
    assert.equal(result.status, 401);
    assert.match(errorMessage(result.body), /nonce/i);

    await server.close();
    await idp.close();
  });

  it("is not offered when the provider does not advertise it", async () => {
    const idp = await startStubIdp();
    idp.backchannelLogout = false;
    const server = await startTestServer({ oidc: configuredOidc(idp.issuer) });
    const result = await postLogout(server, logoutToken(idp));
    assert.equal(result.status, 404);
    assert.equal(errorCode(result.body), "not_found");

    await server.close();
    await idp.close();
  });
});

describe("oidc: configuration", () => {
  it("parses OIDC_ROLE_MAP and drops roles it refuses to grant", () => {
    const parsed = parseRoleMap('{"admins":"admin","owners":"owner","bad":"root"}');
    assert.deepEqual(parsed.roleMap, { admins: "admin" });
    assert.match(parsed.warning ?? "", /owners.*bad/);

    const broken = parseRoleMap("{not json");
    assert.deepEqual(broken.roleMap, {});
    assert.match(broken.warning ?? "", /not valid JSON/i);
  });

  it("clamps a default role that would be a promotion", () => {
    const config = loadOidcConfig({
      OIDC_ISSUER_URL: "https://idp.example.com/realms/dirgha",
      OIDC_CLIENT_ID: "id",
      OIDC_CLIENT_SECRET: "secret",
      OIDC_DEFAULT_ROLE: "admin",
    } as NodeJS.ProcessEnv);
    assert.equal(config.defaultRole, "viewer");
    assert.match(config.roleMapWarning ?? "", /OIDC_DEFAULT_ROLE/);
    assert.equal(oidcEnabled(config), true);
  });

  it("is disabled without a client secret, and derives the discovery URL from the issuer", () => {
    const incomplete = loadOidcConfig({
      OIDC_ISSUER_URL: "https://idp.example.com/realms/dirgha/",
      OIDC_CLIENT_ID: "id",
    } as NodeJS.ProcessEnv);
    assert.equal(oidcEnabled(incomplete), false);
    assert.equal(incomplete.issuerUrl, "https://idp.example.com/realms/dirgha");
    assert.equal(incomplete.scopes, "openid profile email");
    assert.equal(incomplete.groupClaim, "groups");
  });
});

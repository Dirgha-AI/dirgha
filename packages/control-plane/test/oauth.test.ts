/**
 * OAuth 2.0 sign-in.
 *
 * A local HTTP server stands in for GitHub and Google, so the whole flow —
 * authorise start, PKCE, code exchange, profile fetch, account linking, session
 * issue — runs against real HTTP with no network and no mocked module.
 */

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, cookieValue, startTestServer, type TestServer } from "./support.ts";

interface FakeProfile {
  id: string;
  login: string;
  name: string;
  email: string;
  verified: boolean;
  emails: Array<{ email: string; primary: boolean; verified: boolean }>;
}

interface FakeProvider {
  baseUrl: string;
  profile: FakeProfile;
  tokenRequests: URLSearchParams[];
  close(): Promise<void>;
}

async function startFakeProvider(initial: Partial<FakeProfile> = {}): Promise<FakeProvider> {
  const state: FakeProvider = {
    baseUrl: "",
    profile: {
      id: "1234567",
      login: "octocat",
      name: "Ada Lovelace",
      email: "ada@example.com",
      verified: true,
      emails: [{ email: "ada@example.com", primary: true, verified: true }],
      ...initial,
    },
    tokenRequests: [],
    async close() {},
  };

  const readBody = async (req: import("node:http").IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };

  const json = (res: import("node:http").ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const profile = state.profile;

      if (url.pathname === "/github/token" && req.method === "POST") {
        state.tokenRequests.push(new URLSearchParams(await readBody(req)));
        json(res, 200, { access_token: "gh-access-token", token_type: "bearer", scope: "read:user user:email" });
        return;
      }
      if (url.pathname === "/github/user") {
        assert.equal(req.headers.authorization, "Bearer gh-access-token");
        json(res, 200, {
          id: Number(profile.id),
          login: profile.login,
          name: profile.name,
          email: null,
          avatar_url: "https://avatars.example/octocat.png",
        });
        return;
      }
      if (url.pathname === "/github/user/emails") {
        json(res, 200, profile.emails.length > 0 ? profile.emails : [{ email: profile.email, primary: true, verified: profile.verified }]);
        return;
      }
      if (url.pathname === "/google/token" && req.method === "POST") {
        state.tokenRequests.push(new URLSearchParams(await readBody(req)));
        json(res, 200, { access_token: "g-access-token", token_type: "Bearer", expires_in: 3599 });
        return;
      }
      if (url.pathname === "/google/v1/userinfo") {
        assert.equal(req.headers.authorization, "Bearer g-access-token");
        json(res, 200, {
          sub: profile.id,
          email: profile.email,
          email_verified: profile.verified,
          name: profile.name,
          picture: "https://avatars.example/ada.png",
        });
        return;
      }
      json(res, 404, { error: "not_found", path: url.pathname });
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

function configuredOAuth(baseUrl: string) {
  return {
    redirectBase: null,
    successPath: null,
    stateTtlSeconds: 600,
    github: {
      clientId: "github-client-id",
      clientSecret: "github-client-secret",
      authorizeUrl: `${baseUrl}/github/authorize`,
      tokenUrl: `${baseUrl}/github/token`,
      apiBase: `${baseUrl}/github`,
    },
    google: {
      clientId: "google-client-id",
      clientSecret: "google-client-secret",
      authorizeUrl: `${baseUrl}/google/authorize`,
      tokenUrl: `${baseUrl}/google/token`,
      apiBase: `${baseUrl}/google`,
    },
  };
}

function unconfiguredOAuth() {
  return {
    redirectBase: null,
    successPath: null,
    stateTtlSeconds: 600,
    github: {
      clientId: null,
      clientSecret: null,
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      apiBase: "https://api.github.com",
    },
    google: {
      clientId: null,
      clientSecret: null,
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      apiBase: "https://openidconnect.googleapis.com",
    },
  };
}

/** Navigate without following redirects, the way a browser's first hop does. */
async function navigate(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; location: string | null; setCookie: string[]; body: unknown; text: string }> {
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
    text,
  };
}

interface Flow {
  state: string;
  cookie: string;
  challenge: string;
}

async function startFlow(server: TestServer, provider: "github" | "google" = "github"): Promise<Flow> {
  const started = await navigate(`${server.baseUrl}/api/auth/${provider}`);
  assert.equal(started.status, 303, `authorize start returned ${started.status}`);
  const location = new URL(started.location as string);
  const state = location.searchParams.get("state");
  const cookie = cookieValue(started.setCookie, "dirgha_oauth");
  assert.ok(state, "authorize URL carries a state");
  assert.ok(cookie, "state cookie is set on the browser");
  assert.equal(cookie, state, "the cookie carries the same value as the state parameter");
  return { state, cookie, challenge: location.searchParams.get("code_challenge") as string };
}

function callbackUrl(server: TestServer, provider: string, state: string, code = "auth-code"): string {
  return `${server.baseUrl}/api/auth/callback/${provider}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
}

describe("oauth: provider availability", () => {
  it("reports only the providers that have credentials", async () => {
    const server = await startTestServer({ oauth: unconfiguredOAuth() });
    const off = await api<{ github: boolean; google: boolean; oidc: boolean; saml: boolean; password: boolean }>(
      server.baseUrl,
      "GET",
      "/api/v1/auth/providers",
    );
    assert.equal(off.status, 200);
    assert.deepEqual(off.body, { github: false, google: false, oidc: false, saml: false, password: true });

    const configured = await startTestServer({
      oauth: configuredOAuth("http://127.0.0.1:9"),
    });
    const on = await api<{ github: boolean; google: boolean; oidc: boolean; saml: boolean; password: boolean }>(
      configured.baseUrl,
      "GET",
      "/api/v1/auth/providers",
    );
    assert.deepEqual(on.body, { github: true, google: true, oidc: false, saml: false, password: true });
    await configured.close();
    await server.close();
  });

  it("refuses a start for a provider with no credentials, and an unknown provider path", async () => {
    const unconfigured = await startTestServer({ oauth: unconfiguredOAuth() });
    const start = await navigate(`${unconfigured.baseUrl}/api/auth/github`);
    assert.equal(start.status, 404);
    assert.equal((start.body as { error: { code: string } }).error.code, "not_found");

    const unknown = await navigate(`${unconfigured.baseUrl}/api/auth/callback/myspace?code=x&state=y`);
    assert.equal(unknown.status, 404);
    await unconfigured.close();
  });
});

describe("oauth: state handling", () => {
  it("rejects a callback whose state does not match the browser", async () => {
    const provider = await startFakeProvider();
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });
    const flow = await startFlow(server);

    const wrongState = await navigate(callbackUrl(server, "github", "not-the-state"), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(wrongState.status, 400);
    assert.match((wrongState.body as { error: { message: string } }).error.message, /state does not match/i);

    const noCookie = await navigate(callbackUrl(server, "github", flow.state));
    assert.equal(noCookie.status, 400);

    const noState = await navigate(`${server.baseUrl}/api/auth/callback/github?code=abc`, {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(noState.status, 400);

    assert.equal(server.repo.identityByProvider("github", provider.profile.id), undefined);
    await server.close();
    await provider.close();
  });

  it("consumes a state exactly once, so a replayed callback fails", async () => {
    const provider = await startFakeProvider();
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });
    const flow = await startFlow(server);

    const first = await navigate(callbackUrl(server, "github", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(first.status, 303, `first callback returned ${first.status}: ${first.text}`);

    const replay = await navigate(callbackUrl(server, "github", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(replay.status, 400);
    assert.match((replay.body as { error: { message: string } }).error.message, /already used|unknown/i);
    assert.equal(provider.tokenRequests.length, 1, "the code was exchanged only once");

    await server.close();
    await provider.close();
  });
});

describe("oauth: verified email required", () => {
  it("refuses a GitHub account whose addresses are all unverified", async () => {
    const provider = await startFakeProvider({
      emails: [{ email: "ada@example.com", primary: true, verified: false }],
    });
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });
    const flow = await startFlow(server);

    const result = await navigate(callbackUrl(server, "github", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(result.status, 403);
    assert.equal((result.body as { error: { code: string } }).error.code, "oauth_email_unverified");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined, "no account was created");
    assert.equal(server.repo.identityByProvider("github", provider.profile.id), undefined);

    await server.close();
    await provider.close();
  });

  it("refuses a Google account Google reports as unverified", async () => {
    const provider = await startFakeProvider({ id: "google-sub-1", email: "ada@gmail.example", verified: false });
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });
    const flow = await startFlow(server, "google");

    const result = await navigate(callbackUrl(server, "google", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(result.status, 403);
    assert.equal((result.body as { error: { code: string } }).error.code, "oauth_email_unverified");

    await server.close();
    await provider.close();
  });
});

describe("oauth: successful sign-in", () => {
  it("creates one user and one identity, issues the cookie session, and links on the second login", async () => {
    const provider = await startFakeProvider();
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });

    // ── first sign-in creates the account ──────────────────────────────────
    const first = await startFlow(server);

    const signIn = await navigate(callbackUrl(server, "github", first.state), {
      cookie: `dirgha_oauth=${first.state}`,
    });
    assert.equal(signIn.status, 303, `callback returned ${signIn.status}: ${signIn.text}`);
    const sessionCookie = cookieValue(signIn.setCookie, "dirgha_session");
    assert.ok(sessionCookie, "a session cookie was issued");

    const me = await api<{ user: { id: string; email: string; name: string } }>(
      server.baseUrl,
      "GET",
      "/api/v1/auth/me",
      { cookie: `dirgha_session=${sessionCookie}` },
    );
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "ada@example.com");
    assert.equal(me.body.user.name, "Ada Lovelace");

    const identity = server.repo.identityByProvider("github", provider.profile.id);
    assert.ok(identity, "the identity row exists");
    assert.equal(identity?.userId, me.body.user.id);
    assert.equal(identity?.email, "ada@example.com");

    // ── PKCE and the code exchange are real ────────────────────────────────
    assert.equal(provider.tokenRequests.length, 1);
    const form = provider.tokenRequests[0] as URLSearchParams;
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("client_id"), "github-client-id");
    assert.equal(form.get("code"), "auth-code");
    assert.equal(form.get("redirect_uri"), `${server.baseUrl}/api/auth/callback/github`);
    const verifier = form.get("code_verifier");
    assert.ok(verifier, "the exchange carries the PKCE verifier");
    assert.equal(
      createHash("sha256").update(verifier as string, "ascii").digest("base64url"),
      first.challenge,
      "the verifier matches the challenge the provider was given",
    );

    // ── second sign-in links, never duplicates ─────────────────────────────
    const second = await startFlow(server);
    const again = await navigate(callbackUrl(server, "github", second.state), {
      cookie: `dirgha_oauth=${second.state}`,
    });
    assert.equal(again.status, 303, `second callback returned ${again.status}: ${again.text}`);

    const users = server.repo.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    const identities = server.repo.db.prepare("SELECT COUNT(*) AS n FROM oauth_identities").get() as { n: number };
    assert.equal(users.n, 1, "exactly one user exists");
    assert.equal(identities.n, 1, "exactly one identity exists");

    const secondMe = await api<{ user: { id: string } }>(server.baseUrl, "GET", "/api/v1/auth/me", {
      cookie: `dirgha_session=${cookieValue(again.setCookie, "dirgha_session")}`,
    });
    assert.equal(secondMe.body.user.id, me.body.user.id, "the second login is the same account");

    await server.close();
    await provider.close();
  });

  it("attaches the identity to an existing password account with the same verified email", async () => {
    // GitHub's /user carries no email, so /user/emails is authoritative: the
    // verified address must match the account being linked.
    const provider = await startFakeProvider({
      id: "999",
      email: "salik@example.com",
      emails: [{ email: "salik@example.com", primary: true, verified: true }],
    });
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });

    const registered = await api<{ user: { id: string } }>(server.baseUrl, "POST", "/api/v1/auth/register", {
      body: { email: "salik@example.com", password: "correct-horse-battery-staple", name: "Salik" },
    });
    assert.equal(registered.status, 201);

    const flow = await startFlow(server);
    const signIn = await navigate(callbackUrl(server, "github", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(signIn.status, 303, `callback returned ${signIn.status}: ${signIn.text}`);

    const users = server.repo.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    assert.equal(users.n, 1, "no second account was created");
    const identity = server.repo.identityByProvider("github", "999");
    assert.equal(identity?.userId, registered.body.user.id, "the identity points at the existing account");

    await server.close();
    await provider.close();
  });

  it("signs in through Google and still honours a same-origin redirect", async () => {
    const provider = await startFakeProvider({ id: "google-sub-2", email: "ada@gmail.example", name: "Ada G" });
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });

    const started = await navigate(`${server.baseUrl}/api/auth/google?redirect=%2Fconsole%2Fsettings`);
    const location = new URL(started.location as string);
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("scope"), "openid email profile");

    const state = location.searchParams.get("state") as string;
    const signIn = await navigate(callbackUrl(server, "google", state), {
      cookie: `dirgha_oauth=${cookieValue(started.setCookie, "dirgha_oauth")}`,
    });
    assert.equal(signIn.status, 303);
    assert.equal(signIn.location, "/console/settings");

    assert.ok(cookieValue(signIn.setCookie, "dirgha_session"), "a session cookie was issued");

    await server.close();
    await provider.close();
  });

  it("ignores an off-site redirect and falls back to the API when no static dir is served", async () => {
    const provider = await startFakeProvider({ id: "777", email: "ada@example.com" });
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });

    const started = await navigate(`${server.baseUrl}/api/auth/github?redirect=https%3A%2F%2Fevil.example`);
    const state = new URL(started.location as string).searchParams.get("state") as string;
    const signIn = await navigate(callbackUrl(server, "github", state), {
      cookie: `dirgha_oauth=${cookieValue(started.setCookie, "dirgha_oauth")}`,
    });
    assert.equal(signIn.status, 303);
    assert.equal(signIn.location, "/api/v1/auth/me");

    await server.close();
    await provider.close();
  });
});

describe("oauth: provider failures", () => {
  it("surfaces a rejected code without leaking the provider body", async () => {
    const provider = await startFakeProvider();
    const server = await startTestServer({ oauth: configuredOAuth(provider.baseUrl) });
    // Point the token URL at a path the fake provider answers with 404.
    server.config.oauth.github.tokenUrl = `${provider.baseUrl}/github/token-missing`;

    const flow = await startFlow(server);
    const result = await navigate(callbackUrl(server, "github", flow.state), {
      cookie: `dirgha_oauth=${flow.state}`,
    });
    assert.equal(result.status, 502);
    const body = result.body as { error: { code: string; message: string } };
    assert.equal(body.error.code, "oauth_provider_unavailable");
    assert.ok(!result.text.includes("client-secret"), "the secret never appears in an error");

    await server.close();
    await provider.close();
  });
});

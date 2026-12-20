/**
 * DESK-28: the desktop sign-in flow against a provider shaped like an
 * enterprise identity provider.
 *
 * `sso.e2e.test.ts` proves the flow runs over real sockets. This suite proves
 * the parts an enterprise deployment actually tests: a discovery document with
 * authorization/token/JWKS endpoints, a registered loopback redirect and
 * nothing else, nonce/state/PKCE bound to the code, an ID token checked for
 * issuer, audience and expiry, refresh rotation with replay detection, and a
 * signing key that rotates (accepted through `kid`) and retires (refused).
 *
 * The client is never mocked. Where a scenario needs the request itself
 * changed — the PKCE tamper below — the change is made on the wire, by the
 * browser adapter, so the provider records what the client really sent.
 */

import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SSO_SESSION_KEY } from "./session";
import { createFakeBrowser } from "./testing/browser";
import {
  CLIENT_ID,
  endpointsOf,
  harnessFor,
  storedSession,
} from "./testing/e2eHarness";
import { type FakeIdp, startFakeIdp } from "./testing/fakeIdp";

let idp: FakeIdp;

beforeEach(async () => {
  idp = await startFakeIdp({ clientId: CLIENT_ID });
});

afterEach(async () => {
  await idp.close();
});

const REDIRECT_URI = "http://127.0.0.1:43117/callback";

interface WireResponse {
  status: number;
  location: string | null;
  body: { error?: string; error_description?: string; [field: string]: unknown };
}

function parseBody(text: string): WireResponse["body"] {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as WireResponse["body"])
      : {};
  } catch {
    return {};
  }
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

/** Send an authorization request the way a browser would, and read the answer. */
async function authorize(
  overrides: Record<string, string | null> = {},
): Promise<WireResponse & { verifier: string; challenge: string }> {
  const pair = pkcePair();
  const base: Record<string, string> = {
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email",
    state: "state-under-test",
    nonce: "nonce-under-test",
    code_challenge: pair.challenge,
    code_challenge_method: "S256",
  };
  const url = new URL(`${idp.issuer}/authorize`);
  for (const [key, value] of Object.entries({ ...base, ...overrides })) {
    if (value !== null) url.searchParams.set(key, value);
  }
  const response = await fetch(url, { redirect: "manual", cache: "no-store" });
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: parseBody(await response.text()),
    ...pair,
  };
}

async function exchange(
  code: string,
  verifier: string,
): Promise<WireResponse> {
  const response = await fetch(`${idp.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }).toString(),
    redirect: "manual",
  });
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: parseBody(await response.text()),
  };
}

describe("desktop SSO against an enterprise-shaped provider", () => {
  it("signs in through the discovery document and the registered callback", async () => {
    const { client, vault, platform } = await harnessFor(idp);
    const discovery = await endpointsOf(idp);
    expect(discovery.issuer).toBe(idp.issuer);
    expect(discovery.authorizationEndpoint).toBe(`${idp.issuer}/authorize`);
    expect(discovery.tokenEndpoint).toBe(`${idp.issuer}/token`);
    expect(discovery.jwksUri).toBe(`${idp.issuer}/jwks`);

    const identity = await client.signIn();

    expect(identity.email).toBe("asha@example.test");
    const request = idp.authorizeRequests[0];
    const callback = new URL(platform.redirectUris[0]);
    expect(callback.protocol).toBe("http:");
    expect(callback.hostname).toBe("127.0.0.1");
    expect(callback.pathname).toBe("/callback");
    expect(request.get("redirect_uri")).toBe(platform.redirectUris[0]);
    expect(request.get("scope")).toContain("openid");
    expect(request.get("state")).toHaveLength(43);
    expect(request.get("nonce")).toHaveLength(43);
    expect(request.get("code_challenge_method")).toBe("S256");
    expect(idp.rejectedRedirects).toHaveLength(0);
    expect(idp.signedKeyIds).toEqual([idp.publishedKeyIds[0]]);
    expect(idp.jwksFetches).toBe(1);

    const session = await storedSession(vault);
    expect(session?.subject).toBe("user-asha");
    expect(session?.issuer).toBe(idp.issuer);
    expect(client.snapshot().status).toBe("signed-in");
  });

  it("refuses a code exchanged with a verifier that does not match the challenge", async () => {
    // The provider records whatever challenge the request carried. A proxy
    // that rewrites it leaves the client holding the verifier for the one it
    // minted, and the redemption must fail rather than be retried blindly.
    let tampered = false;
    const browser = createFakeBrowser({
      fetchImpl: (input, init) => {
        const url = new URL(input);
        if (url.pathname === "/authorize") {
          tampered = true;
          url.searchParams.set(
            "code_challenge",
            randomBytes(32).toString("base64url"),
          );
        }
        return fetch(url.toString(), init);
      },
    });
    const { client, vault } = await harnessFor(idp, { browser });

    // The provider answers `invalid_grant`, which the flow reports as a dead
    // authorization code: the only useful advice is to start again.
    await expect(client.signIn()).rejects.toMatchObject({ code: "expired_code" });

    expect(tampered).toBe(true);
    const exchangeRequest = idp.tokenRequests[0];
    expect(exchangeRequest.codeVerifier).toHaveLength(43);
    expect(
      createHash("sha256")
        .update(exchangeRequest.codeVerifier ?? "")
        .digest("base64url"),
    ).not.toBe(idp.authorizeRequests[0].get("code_challenge"));
    expect(client.snapshot().status).toBe("error");
    expect(await storedSession(vault)).toBeNull();
  });

  it("refuses an ID token minted for another nonce", async () => {
    idp.setMode("bad-nonce");
    const { client, vault } = await harnessFor(idp);

    await expect(client.signIn()).rejects.toMatchObject({
      code: "nonce_mismatch",
    });
    expect(client.snapshot().status).toBe("error");
    expect(await storedSession(vault)).toBeNull();
  });

  it("refuses an ID token whose expiry is in the past", async () => {
    idp.setMode("expired-token");
    const { client, vault } = await harnessFor(idp);

    await expect(client.signIn()).rejects.toMatchObject({
      code: "token_expired",
    });
    expect(client.snapshot().status).toBe("error");
    expect(await storedSession(vault)).toBeNull();
  });

  it("refuses an ID token minted for another audience", async () => {
    idp.setMode("bad-audience");
    const { client, vault } = await harnessFor(idp);

    await expect(client.signIn()).rejects.toMatchObject({
      code: "audience_mismatch",
    });
    expect(client.snapshot().status).toBe("error");
    expect(await storedSession(vault)).toBeNull();
  });

  it("accepts an ID token signed with a rotated key, found through its kid", async () => {
    const { client } = await harnessFor(idp);
    await client.signIn();
    const firstKid = idp.publishedKeyIds[0];
    expect(idp.jwksFetches).toBe(1);

    const rotated = idp.rotateSigningKey();
    expect(rotated).not.toBe(firstKid);
    expect(idp.publishedKeyIds).toEqual([rotated, firstKid]);

    const identity = await client.signIn();

    expect(identity.subject).toBe("user-asha");
    expect(idp.signedKeyIds.at(-1)).toBe(rotated);
    // The cached key set does not name the new key, so exactly one refetch
    // follows the signature failure.
    expect(idp.jwksFetches).toBe(2);
    expect(client.snapshot().status).toBe("signed-in");
  });

  it("refuses an ID token signed with a key the provider has retired", async () => {
    const retired = idp.publishedKeyIds[0];
    idp.rotateSigningKey();
    idp.retireSigningKey(retired);
    expect(idp.publishedKeyIds).not.toContain(retired);
    expect(idp.retiredKeyIds).toEqual([retired]);
    idp.setMode("stale-signing-key");

    const { client, vault } = await harnessFor(idp);
    await expect(client.signIn()).rejects.toMatchObject({
      code: "signature_invalid",
    });

    expect(idp.signedKeyIds.at(-1)).toBe(retired);
    // One fetch cannot find a withdrawn key; the retry after the signature
    // failure is bounded to a single attempt.
    expect(idp.jwksFetches).toBe(2);
    expect(await storedSession(vault)).toBeNull();
    expect(client.snapshot().status).toBe("error");
  });

  it("answers only the registered loopback callback and never redirects elsewhere", async () => {
    const refused = [
      "https://evil.example.test/callback",
      "https://127.0.0.1:43117/callback",
      "http://localhost:43117/callback",
      "http://127.0.0.1:0/callback",
      "http://127.0.0.1:43117/not-the-callback",
      "http://127.0.0.1:43117/callback?extra=1",
      "http://user:pw@127.0.0.1:43117/callback",
    ];
    for (const candidate of refused) {
      const answer = await authorize({ redirect_uri: candidate });
      expect(answer.status).toBe(400);
      // No Location at all: an unvalidated redirect_uri must not be echoed.
      expect(answer.location).toBeNull();
      expect(answer.body.error).toBe("invalid_request");
      expect(answer.body).not.toHaveProperty("code");
    }
    expect(idp.rejectedRedirects).toEqual(refused);
    expect(idp.issuedCodes).toBe(0);

    const accepted = await authorize();
    expect(accepted.status).toBe(302);
    const location = new URL(accepted.location ?? "");
    expect(`${location.protocol}//${location.host}${location.pathname}`).toBe(
      REDIRECT_URI,
    );
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("state-under-test");
    expect(idp.issuedCodes).toBe(1);
  });

  it("refuses an authorization request that is not code + S256 + openid + nonce", async () => {
    const incomplete: Record<string, string | null>[] = [
      { response_type: "token" },
      { code_challenge_method: "plain" },
      { code_challenge: randomBytes(16).toString("base64url") },
      { nonce: null },
      { state: null },
      { scope: "profile email" },
      { client_id: "another-client" },
    ];
    for (const overrides of incomplete) {
      const answer = await authorize(overrides);
      expect(answer.status).toBe(400);
      expect(answer.location).toBeNull();
      expect(answer.body.error).toBe("invalid_request");
    }
    // The redirect URI was valid every time, so nothing was refused for it.
    expect(idp.rejectedRedirects).toHaveLength(0);
    expect(idp.issuedCodes).toBe(0);
  });

  it("refuses a replayed authorization code at the token endpoint", async () => {
    const request = await authorize();
    const code = new URL(request.location ?? "").searchParams.get("code") ?? "";

    const first = await exchange(code, request.verifier);
    expect(first.status).toBe(200);
    expect(first.body.id_token).toEqual(expect.any(String));

    const replay = await exchange(code, request.verifier);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
    expect(replay.body).not.toHaveProperty("access_token");
  });

  it("refuses a replayed refresh token and clears the session", async () => {
    const { client, vault } = await harnessFor(idp);
    await client.signIn();
    const firstSession = await storedSession(vault);
    expect(firstSession?.refreshToken).toBe(idp.issuedRefreshTokens[0]);

    await client.refresh();
    expect(idp.issuedRefreshTokens).toHaveLength(2);
    expect(idp.issuedRefreshTokens[1]).not.toBe(idp.issuedRefreshTokens[0]);

    // Re-presenting a rotated token is what a stolen token looks like, so the
    // provider rejects the grant and the client drops the session.
    await vault.write(SSO_SESSION_KEY, JSON.stringify(firstSession));
    await expect(client.refresh()).rejects.toMatchObject({
      code: "session_expired",
    });
    expect(client.snapshot().status).toBe("signed-out");
    expect(await storedSession(vault)).toBeNull();
  });
});

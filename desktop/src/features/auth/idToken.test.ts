// @vitest-environment node
/**
 * ID token verification and the session store: the claim checks that make a
 * token unambiguous, and the vault's fail-closed parsing. A throwaway RSA key
 * per case keeps the signature tests honest without a fixture credential.
 */

import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { SsoError } from "./errors";
import {
  decodeIdToken,
  validateIdTokenClaims,
  verifyIdTokenSignature,
} from "./idToken";
import { createSsoClient } from "./oidcClient";
import { base64UrlEncode } from "./pkce";
import { createUnconfiguredPlatform } from "./ports";
import {
  SSO_SESSION_KEY,
  clearSession,
  createMemoryVault,
  identityOf,
  isSessionExpired,
  loadSession,
  parseSession,
  saveSession,
  serializeSession,
} from "./session";

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (cause) {
    return (cause as SsoError).code;
  }
}

function signJwt(
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", typ: "JWT", kid: "k1" },
): { token: string; jwk: JsonWebKey } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const signingInput = `${base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(header)),
  )}.${base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)))}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(privateKey)
    .toString("base64url");
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  } as JsonWebKey;
  return { token: `${signingInput}.${signature}`, jwk };
}

const baseClaims = () => ({
  iss: "https://idp.example.test",
  aud: "client-1",
  sub: "user-1",
  exp: Math.floor(Date.now() / 1000) + 600,
  nonce: "nonce-1",
  email: "asha@example.test",
});

describe("ID token", () => {
  it("verifies the signature and the claims of a well-formed token", async () => {
    const { token, jwk } = signJwt(baseClaims());
    const decoded = decodeIdToken(token);
    await verifyIdTokenSignature(decoded, [jwk]);
    validateIdTokenClaims(decoded.claims, {
      issuer: "https://idp.example.test",
      clientId: "client-1",
      nonce: "nonce-1",
      nowMs: Date.now(),
    });
  });

  it("refuses a token signed by another key", async () => {
    const signed = signJwt(baseClaims());
    const other = signJwt(baseClaims());
    const decoded = decodeIdToken(signed.token);
    await expect(
      verifyIdTokenSignature(decoded, [other.jwk]),
    ).rejects.toMatchObject({ code: "signature_invalid" });
  });

  it("refuses the none algorithm outright", async () => {
    const { token } = signJwt(baseClaims(), { alg: "none" });
    const decoded = decodeIdToken(token);
    await expect(
      verifyIdTokenSignature(decoded, []),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("refuses a token with another nonce", () => {
    const { token } = signJwt({ ...baseClaims(), nonce: "other" });
    const code = codeOf(() =>
      validateIdTokenClaims(decodeIdToken(token).claims, {
        issuer: "https://idp.example.test",
        clientId: "client-1",
        nonce: "nonce-1",
        nowMs: Date.now(),
      }),
    );
    expect(code).toBe("nonce_mismatch");
  });

  it("refuses an expired token", () => {
    const { token } = signJwt({
      ...baseClaims(),
      exp: Math.floor(Date.now() / 1000) - 1,
    });
    const code = codeOf(() =>
      validateIdTokenClaims(decodeIdToken(token).claims, {
        issuer: "https://idp.example.test",
        clientId: "client-1",
        nonce: "nonce-1",
        nowMs: Date.now(),
        clockSkewMs: 0,
      }),
    );
    expect(code).toBe("token_expired");
  });

  it("refuses another audience or issuer", () => {
    const wrongAudience = signJwt({ ...baseClaims(), aud: "client-2" });
    const audienceCode = codeOf(() =>
      validateIdTokenClaims(decodeIdToken(wrongAudience.token).claims, {
        issuer: "https://idp.example.test",
        clientId: "client-1",
        nonce: "nonce-1",
        nowMs: Date.now(),
      }),
    );
    expect(audienceCode).toBe("audience_mismatch");

    const wrongIssuer = signJwt({
      ...baseClaims(),
      iss: "https://elsewhere.example.test",
    });
    const issuerCode = codeOf(() =>
      validateIdTokenClaims(decodeIdToken(wrongIssuer.token).claims, {
        issuer: "https://idp.example.test",
        clientId: "client-1",
        nonce: "nonce-1",
        nowMs: Date.now(),
      }),
    );
    expect(issuerCode).toBe("issuer_mismatch");
  });

  it("accepts an audience array with a matching authorised party", () => {
    const { token } = signJwt({
      ...baseClaims(),
      aud: ["client-1", "client-2"],
      azp: "client-1",
    });
    expect(() =>
      validateIdTokenClaims(decodeIdToken(token).claims, {
        issuer: "https://idp.example.test",
        clientId: "client-1",
        nonce: "nonce-1",
        nowMs: Date.now(),
      }),
    ).not.toThrow();
  });

  it("refuses a token that is not a compact JWS", () => {
    expect(codeOf(() => decodeIdToken("not-a-token"))).toBe("malformed_response");
  });
});

describe("session store", () => {
  const session = {
    issuer: "https://idp.example.test",
    clientId: "client-1",
    subject: "user-1",
    email: "asha@example.test",
    accessToken: "access-token-value",
    refreshToken: "refresh-token-value",
    idToken: "id-token-value",
    tokenType: "Bearer",
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_300_000,
  };

  it("round-trips a session through a vault and keeps tokens out of identity", async () => {
    const vault = createMemoryVault();
    await saveSession(vault, session);
    expect(vault.keys()).toEqual([SSO_SESSION_KEY]);
    expect(await loadSession(vault)).toEqual(session);
    expect(JSON.stringify(identityOf(session))).not.toContain("token-value");
    await clearSession(vault);
    expect(await loadSession(vault)).toBeNull();
    expect(vault.size).toBe(0);
  });

  it("refuses a stored value that is not a complete session", () => {
    expect(parseSession(null)).toBeNull();
    expect(parseSession("not json")).toBeNull();
    expect(parseSession("[]")).toBeNull();
    expect(parseSession(JSON.stringify({ ...session, accessToken: undefined }))).toBeNull();
    expect(parseSession(JSON.stringify({ ...session, expiresAt: "soon" }))).toBeNull();
  });

  it("treats the session as stale inside the refresh skew", () => {
    expect(isSessionExpired(session, session.expiresAt - 60_000)).toBe(false);
    expect(isSessionExpired(session, session.expiresAt - 10_000)).toBe(true);
    expect(isSessionExpired(session, session.expiresAt, 0)).toBe(true);
  });

  it("serializes deterministically enough to hash", () => {
    expect(serializeSession(session)).toBe(serializeSession(session));
  });

  it("reports a broken vault as storage_unavailable", async () => {
    const broken = {
      persistent: true,
      read: () => Promise.reject(new Error("no keyring")),
      write: () => Promise.reject(new Error("no keyring")),
      remove: () => Promise.reject(new Error("no keyring")),
    };
    await expect(loadSession(broken)).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    const client = createSsoClient({
      endpoints: {
        issuer: "https://idp.example.test",
        authorizationEndpoint: "https://idp.example.test/authorize",
        tokenEndpoint: "https://idp.example.test/token",
      },
      clientId: "client-1",
      platform: createUnconfiguredPlatform(broken),
    });
    await expect(client.restore()).rejects.toMatchObject({
      code: "storage_unavailable",
    });
  });
});

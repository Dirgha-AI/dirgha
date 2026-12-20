// @vitest-environment node
/**
 * PKCE, the authorization request and the redirect: the protocol rules that
 * do not need a socket. The RFC 7636 vector pins the challenge derivation; the
 * state checks pin the order in which a redirect is trusted.
 */

import { describe, expect, it } from "vitest";

import {
  correlateCallback,
  createAuthorizationRequest,
  parseAuthorizationCallback,
} from "./authorization";
import { SsoError } from "./errors";
import {
  type CryptoAdapter,
  base64UrlEncode,
  createPkcePair,
  createWebCryptoAdapter,
  isBase64Url,
  isValidPkceVerifier,
  randomToken,
  secureEqual,
} from "./pkce";
import { assertSecureEndpoint, isLoopbackHost } from "./urls";

const web = createWebCryptoAdapter();

/** The code of the SsoError a synchronous call throws, or undefined. */
function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (cause) {
    return (cause as SsoError).code;
  }
}

function counterCrypto(): CryptoAdapter {
  let next = 0;
  return {
    randomBytes(length) {
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) {
        bytes[index] = (next += 1) % 256;
      }
      return bytes;
    },
    sha256: (text) => web.sha256(text),
  };
}

describe("PKCE", () => {
  it("matches the RFC 7636 Appendix B vector", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(await web.sha256(verifier)).toBeInstanceOf(Uint8Array);
    expect(base64UrlEncode(await web.sha256(verifier))).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    expect(isValidPkceVerifier(verifier)).toBe(true);
  });

  it("mints a 43-character verifier and a distinct S256 challenge", async () => {
    const pair = await createPkcePair();
    expect(pair.method).toBe("S256");
    expect(pair.verifier).toHaveLength(43);
    expect(pair.challenge).toHaveLength(43);
    expect(pair.challenge).not.toBe(pair.verifier);
    expect(base64UrlEncode(await web.sha256(pair.verifier))).toBe(pair.challenge);
    expect(isBase64Url(pair.challenge)).toBe(true);
  });

  it("rejects verifiers outside the RFC 7636 range", () => {
    expect(isValidPkceVerifier("short")).toBe(false);
    expect(isValidPkceVerifier("a".repeat(43))).toBe(true);
    expect(isValidPkceVerifier("a".repeat(129))).toBe(false);
    expect(isValidPkceVerifier(`${"a".repeat(42)}+`)).toBe(false);
  });

  it("mints distinct state and nonce values", () => {
    const adapter = counterCrypto();
    expect(randomToken(adapter)).not.toBe(randomToken(adapter));
    expect(randomToken(adapter)).toHaveLength(43);
  });

  it("compares secrets without an early exit", () => {
    expect(secureEqual("abc", "abc")).toBe(true);
    expect(secureEqual("abc", "abd")).toBe(false);
    expect(secureEqual("abc", "abcd")).toBe(false);
    expect(secureEqual("", "a")).toBe(false);
  });
});

describe("authorization request", () => {
  const build = (extraParams?: Record<string, string>) =>
    createAuthorizationRequest(
      {
        authorizationEndpoint: "https://idp.example.test/authorize",
        clientId: "client-1",
        redirectUri: "http://127.0.0.1:49152/callback",
        scopes: ["openid", "email"],
        extraParams,
      },
      counterCrypto(),
    );

  it("carries PKCE, state and nonce and never lets a caller override them", async () => {
    const request = await build({ state: "attacker", prompt: "select_account" });
    const url = new URL(request.url);

    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("scope")).toBe("openid email");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(request.state);
    expect(url.searchParams.get("state")).not.toBe("attacker");
    expect(url.searchParams.get("nonce")).toBe(request.nonce);
    expect(url.searchParams.get("prompt")).toBe("select_account");
  });

  it("parses the callback and correlates the state", () => {
    const callback = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?code=abc&state=xyz",
    );
    expect(correlateCallback(callback, "xyz")).toEqual({ code: "abc", state: "xyz" });
  });

  it("refuses a callback with no state", () => {
    const callback = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?code=abc",
    );
    expect(codeOf(() => correlateCallback(callback, "xyz"))).toBe("invalid_state");
  });

  it("refuses a state that is not the one it minted", () => {
    const callback = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?code=abc&state=other",
    );
    expect(codeOf(() => correlateCallback(callback, "xyz"))).toBe("state_mismatch");
  });

  it("maps Deny and other provider errors", () => {
    const denied = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?error=access_denied&state=xyz",
    );
    expect(codeOf(() => correlateCallback(denied, "xyz"))).toBe("access_denied");
    const other = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?error=temporarily_unavailable&state=xyz",
    );
    expect(codeOf(() => correlateCallback(other, "xyz"))).toBe("idp_error");
  });

  it("refuses a callback with neither code nor error", () => {
    const callback = parseAuthorizationCallback(
      "http://127.0.0.1:49152/callback?state=xyz",
    );
    expect(codeOf(() => correlateCallback(callback, "xyz"))).toBe("malformed_response");
  });
});

describe("endpoint rules", () => {
  it("accepts HTTPS and loopback HTTP only", () => {
    expect(assertSecureEndpoint("https://idp.example.test/token").host).toBe(
      "idp.example.test",
    );
    expect(assertSecureEndpoint("http://127.0.0.1:8080/token").port).toBe("8080");
    expect(isLoopbackHost("localhost")).toBe(true);
  });

  it("refuses cleartext, credentials and garbage", () => {
    for (const raw of [
      "http://idp.example.test/token",
      "https://user:pass@idp.example.test/token",
      "not a url",
    ]) {
      expect(() => assertSecureEndpoint(raw)).toThrowError(SsoError);
    }
  });
});

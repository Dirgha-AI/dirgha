/**
 * A local OpenID provider for the SSO tests.
 *
 * Real sockets, real RSA signatures, real PKCE verification: the authorize
 * endpoint checks the challenge, the token endpoint recomputes it from the
 * verifier it receives, and the ID token is signed with a throwaway key that
 * the client verifies against the JWKS this server publishes. Nothing in the
 * client is mocked, so a passing run exercises the shipped protocol code.
 *
 * `mode` switches the failure the provider will produce; tests set it per
 * scenario and read the request logs to prove what the client actually sent.
 */

import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export type FakeIdpMode =
  | "ok"
  | "deny"
  | "tamper-state"
  | "bad-nonce"
  | "bad-issuer"
  | "expire-code"
  | "refresh-fails";

export interface TokenRequestRecord {
  grantType: string;
  clientId?: string;
  redirectUri?: string;
  codeVerifier?: string;
  codeChallengeMethod?: string;
  refreshToken?: string;
}

export interface FakeIdp {
  issuer: string;
  endpoints: {
    issuer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    endSessionEndpoint: string;
    jwksUri: string;
  };
  mode: FakeIdpMode;
  setMode(mode: FakeIdpMode): void;
  authorizeRequests: URLSearchParams[];
  tokenRequests: TokenRequestRecord[];
  logoutRequests: URLSearchParams[];
  issuedAccessTokens: string[];
  issuedRefreshTokens: string[];
  closed: boolean;
  close(): Promise<void>;
}

const CLIENT_ID = "dirgha-desktop-test";

interface PendingCode {
  challenge: string;
  nonce: string;
  redirectUri: string;
  clientId: string;
  used: boolean;
}

function base64Url(input: Buffer | Uint8Array): string {
  return Buffer.from(input).toString("base64url");
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { location, "cache-control": "no-store" });
  response.end();
}

export async function startFakeIdp(
  options: { clientId?: string } = {},
): Promise<FakeIdp> {
  const clientId = options.clientId ?? CLIENT_ID;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const keyId = "test-key-1";
  const publicJwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: keyId,
    alg: "RS256",
    use: "sig",
  };

  const codes = new Map<string, PendingCode>();
  const validRefreshTokens = new Set<string>();
  const state: {
    mode: FakeIdpMode;
    issuer: string;
    closed: boolean;
  } = { mode: "ok", issuer: "", closed: false };

  const authorizeRequests: URLSearchParams[] = [];
  const tokenRequests: TokenRequestRecord[] = [];
  const logoutRequests: URLSearchParams[] = [];
  const issuedAccessTokens: string[] = [];
  const issuedRefreshTokens: string[] = [];

  function signIdToken(claims: Record<string, unknown>): string {
    const header = { alg: "RS256", typ: "JWT", kid: keyId };
    const signingInput = `${base64Url(Buffer.from(JSON.stringify(header)))}.${base64Url(
      Buffer.from(JSON.stringify(claims)),
    )}`;
    const signature = sign(privateKey, signingInput);
    return `${signingInput}.${signature}`;
  }

  function sign(key: KeyObject, input: string): string {
    return createSign("RSA-SHA256").update(input).sign(key).toString("base64url");
  }

  function idTokenClaims(record: PendingCode): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: state.mode === "bad-issuer" ? `${state.issuer}/other` : state.issuer,
      aud: clientId,
      sub: "user-asha",
      exp: now + 300,
      iat: now,
      nonce: state.mode === "bad-nonce" ? "not-the-nonce" : record.nonce,
      email: "asha@example.test",
      email_verified: true,
      name: "Asha Rao",
    };
  }

  function mintTokens(): Record<string, unknown> {
    const accessToken = base64Url(randomBytes(24));
    const refreshToken = base64Url(randomBytes(24));
    issuedAccessTokens.push(accessToken);
    issuedRefreshTokens.push(refreshToken);
    validRefreshTokens.add(refreshToken);
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: refreshToken,
    };
  }

  function handleAuthorize(url: URL, response: ServerResponse): void {
    const params = url.searchParams;
    authorizeRequests.push(new URLSearchParams(params));
    const redirectUri = params.get("redirect_uri") ?? "";
    const returnedState = params.get("state") ?? "";
    const challenge = params.get("code_challenge") ?? "";

    const invalid =
      params.get("response_type") !== "code" ||
      params.get("client_id") !== clientId ||
      !redirectUri ||
      !returnedState ||
      !params.get("nonce") ||
      !challenge ||
      params.get("code_challenge_method") !== "S256";
    if (invalid) {
      json(response, 400, {
        error: "invalid_request",
        error_description: "the authorization request is incomplete",
      });
      return;
    }
    if (state.mode === "deny") {
      redirect(
        response,
        `${redirectUri}?error=access_denied&error_description=user+declined&state=${encodeURIComponent(
          returnedState,
        )}`,
      );
      return;
    }

    const code = base64Url(randomBytes(18));
    codes.set(code, {
      challenge,
      nonce: params.get("nonce") ?? "",
      redirectUri,
      clientId: params.get("client_id") ?? "",
      used: false,
    });
    const echo = state.mode === "tamper-state" ? `${returnedState}-tampered` : returnedState;
    redirect(
      response,
      `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(echo)}`,
    );
  }

  async function handleToken(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const params = new URLSearchParams(await readBody(request));
    const record: TokenRequestRecord = {
      grantType: params.get("grant_type") ?? "",
      clientId: params.get("client_id") ?? undefined,
      redirectUri: params.get("redirect_uri") ?? undefined,
      codeVerifier: params.get("code_verifier") ?? undefined,
      codeChallengeMethod: params.get("code_challenge_method") ?? undefined,
      refreshToken: params.get("refresh_token") ?? undefined,
    };
    tokenRequests.push(record);

    if (record.grantType === "authorization_code") {
      if (state.mode === "expire-code") {
        json(response, 400, {
          error: "invalid_grant",
          error_description: "authorization code expired",
        });
        return;
      }
      const code = params.get("code") ?? "";
      const pending = codes.get(code);
      if (!pending || pending.used) {
        json(response, 400, { error: "invalid_grant", error_description: "code is not valid" });
        return;
      }
      if (
        record.clientId !== clientId ||
        params.get("redirect_uri") !== pending.redirectUri
      ) {
        json(response, 400, { error: "invalid_grant", error_description: "request mismatch" });
        return;
      }
      const verifier = params.get("code_verifier") ?? "";
      const computed = createHash("sha256").update(verifier).digest("base64url");
      if (!verifier || computed !== pending.challenge) {
        json(response, 400, {
          error: "invalid_grant",
          error_description: "pkce verification failed",
        });
        return;
      }
      pending.used = true;
      json(response, 200, {
        ...mintTokens(),
        id_token: signIdToken(idTokenClaims(pending)),
      });
      return;
    }

    if (record.grantType === "refresh_token") {
      const token = params.get("refresh_token") ?? "";
      if (state.mode === "refresh-fails" || !validRefreshTokens.has(token)) {
        json(response, 400, {
          error: "invalid_grant",
          error_description: "refresh token is no longer valid",
        });
        return;
      }
      validRefreshTokens.delete(token);
      json(response, 200, { ...mintTokens(), scope: "openid profile email" });
      return;
    }

    json(response, 400, { error: "unsupported_grant_type" });
  }

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      json(response, 200, {
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        end_session_endpoint: `${state.issuer}/logout`,
        jwks_uri: `${state.issuer}/jwks`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        id_token_signing_alg_values_supported: ["RS256"],
        subject_types_supported: ["public"],
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/jwks") {
      json(response, 200, { keys: [publicJwk] });
      return;
    }
    if (request.method === "GET" && url.pathname === "/authorize") {
      handleAuthorize(url, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/token") {
      void handleToken(request, response).catch(() => {
        json(response, 500, { error: "server_error" });
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/logout") {
      void readBody(request).then((body) => {
        logoutRequests.push(new URLSearchParams(body));
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
      });
      return;
    }
    json(response, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("the fake IdP did not bind a port");
  }
  state.issuer = `http://127.0.0.1:${address.port}`;

  return {
    get issuer() {
      return state.issuer;
    },
    get mode() {
      return state.mode;
    },
    setMode(mode) {
      state.mode = mode;
    },
    endpoints: {
      get issuer() {
        return state.issuer;
      },
      get authorizationEndpoint() {
        return `${state.issuer}/authorize`;
      },
      get tokenEndpoint() {
        return `${state.issuer}/token`;
      },
      get endSessionEndpoint() {
        return `${state.issuer}/logout`;
      },
      get jwksUri() {
        return `${state.issuer}/jwks`;
      },
    },
    authorizeRequests,
    tokenRequests,
    logoutRequests,
    issuedAccessTokens,
    issuedRefreshTokens,
    get closed() {
      return state.closed;
    },
    async close() {
      state.closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    },
  };
}

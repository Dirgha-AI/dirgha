/**
 * A local OpenID provider shaped like an enterprise identity provider.
 *
 * This file owns the lifecycle: generate the key ring, bind a real socket,
 * route the endpoints, and expose the logs a test reads. The protocol itself
 * lives in `providerHandlers.ts` and the request rules in `providerWire.ts`.
 *
 * Real sockets, real RSA signatures, real PKCE verification. The authorize
 * endpoint validates the request the way a production server does — an exact
 * registered loopback redirect, `response_type=code`, `openid` in scope, an
 * S256 challenge of the right length and a nonce bound to the code — and the
 * token endpoint recomputes the challenge from the verifier it receives and
 * refuses a code that was already redeemed. The ID token is signed with a key
 * the client verifies against the JWKS this server publishes; the key ring can
 * rotate and retire keys, so `kid` lookup is exercised against a real rotation.
 *
 * `mode` switches the failure the provider will produce; tests set it per
 * scenario and read the request logs to prove what the client actually sent.
 */

import { createServer, type Server } from "node:http";
import { discoveryDocument } from "./discoveryDocument";
import { createKeyRing } from "./keyRing";
import {
  type FakeIdpMode,
  type PendingCode,
  type ProviderContext,
  type ProviderLog,
  type TokenRequestRecord,
  handleAuthorize,
  handleToken,
} from "./providerHandlers";
import { json, readBody } from "./providerWire";

export type { FakeIdpMode, TokenRequestRecord };

export interface FakeIdpEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string;
  jwksUri: string;
}

export interface FakeIdp {
  readonly issuer: string;
  readonly endpoints: FakeIdpEndpoints;
  readonly mode: FakeIdpMode;
  setMode(mode: FakeIdpMode): void;
  /** Mint a new active signing key; the previous one stays published. */
  rotateSigningKey(): string;
  /** Stop publishing `kid`, while this provider may still sign with it. */
  retireSigningKey(kid: string): void;
  readonly publishedKeyIds: string[];
  readonly retiredKeyIds: string[];
  /** Every `kid` an ID token was signed with, in order. */
  readonly signedKeyIds: string[];
  /** How many times the JWKS document was served. */
  readonly jwksFetches: number;
  /** How many authorization codes the provider is currently holding. */
  readonly issuedCodes: number;
  /** `redirect_uri` values the provider refused, in order. */
  readonly rejectedRedirects: string[];
  authorizeRequests: URLSearchParams[];
  tokenRequests: TokenRequestRecord[];
  logoutRequests: URLSearchParams[];
  issuedAccessTokens: string[];
  issuedRefreshTokens: string[];
  readonly closed: boolean;
  close(): Promise<void>;
}

const DEFAULT_CLIENT_ID = "dirgha-desktop-test";

export async function startFakeIdp(
  options: { clientId?: string } = {},
): Promise<FakeIdp> {
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;
  const ring = createKeyRing();
  const codes = new Map<string, PendingCode>();
  const validRefreshTokens = new Set<string>();
  const logoutRequests: URLSearchParams[] = [];
  const state: { mode: FakeIdpMode; issuer: string; closed: boolean } = {
    mode: "ok",
    issuer: "",
    closed: false,
  };
  const log: ProviderLog = {
    authorizeRequests: [],
    tokenRequests: [],
    signedKeyIds: [],
    rejectedRedirects: [],
    accessTokens: [],
    refreshTokens: [],
  };
  let jwksFetches = 0;

  const context: ProviderContext = {
    clientId,
    ring,
    codes,
    validRefreshTokens,
    log,
    mode: () => state.mode,
    issuer: () => state.issuer,
  };

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/openid-configuration"
    ) {
      json(response, 200, discoveryDocument(state.issuer));
      return;
    }
    if (request.method === "GET" && url.pathname === "/jwks") {
      jwksFetches += 1;
      json(response, 200, { keys: ring.published().map((key) => key.jwk) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/authorize") {
      handleAuthorize(context, url, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/token") {
      void handleToken(context, request, response).catch(() => {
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
    rotateSigningKey() {
      return ring.rotate().kid;
    },
    retireSigningKey(kid) {
      ring.retire(kid);
    },
    get publishedKeyIds() {
      return ring.published().map((key) => key.kid);
    },
    get retiredKeyIds() {
      return ring.retired().map((key) => key.kid);
    },
    get signedKeyIds() {
      return log.signedKeyIds;
    },
    get jwksFetches() {
      return jwksFetches;
    },
    get issuedCodes() {
      return codes.size;
    },
    get rejectedRedirects() {
      return log.rejectedRedirects;
    },
    get authorizeRequests() {
      return log.authorizeRequests;
    },
    get tokenRequests() {
      return log.tokenRequests;
    },
    logoutRequests,
    get issuedAccessTokens() {
      return log.accessTokens;
    },
    get issuedRefreshTokens() {
      return log.refreshTokens;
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

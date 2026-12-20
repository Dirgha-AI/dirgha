/**
 * The sign-in flow, assembled from the parts above.
 *
 * One object owns the protocol state machine — signed out → authorizing
 * (browser is open) → exchanging (code is being redeemed) → signed in or a
 * specific error — and every side effect arrives through an injected port:
 * the loopback listener, the browser hand-off, the HTTP client, the clock and
 * the secret store. The snapshot it publishes contains identity fields only,
 * never a token, so a component cannot render one by accident.
 */

import {
  type AuthorizationRequest,
  correlateCallback,
  createAuthorizationRequest,
  parseAuthorizationCallback,
} from "./authorization";
import { type SsoEndpoints } from "./discovery";
import {
  type SsoErrorCode,
  SsoError,
  asSsoError,
  isSsoError,
} from "./errors";
import type { HttpClient } from "./httpClient";
import { createFetchHttpClient } from "./httpClient";
import {
  decodeIdToken,
  validateIdTokenClaims,
  verifyIdTokenSignature,
} from "./idToken";
import { createJwksCache } from "./jwks";
import { type CryptoAdapter, createWebCryptoAdapter } from "./pkce";
import type { LoopbackListener, SsoPlatform } from "./ports";
import {
  type SessionVault,
  type SsoIdentity,
  type SsoSession,
  clearSession,
  createMemoryVault,
  identityOf,
  isSessionExpired,
  loadSession,
  saveSession,
  SESSION_EXPIRY_SKEW_MS,
} from "./session";
import { type SsoSnapshot, viewOf } from "./snapshot";
import { assertSecureEndpoint, endpointHost } from "./urls";
import { exchangeAuthorizationCode, refreshAccessToken } from "./token";

export interface SsoClientOptions {
  endpoints: SsoEndpoints;
  clientId: string;
  platform: SsoPlatform;
  clientSecret?: string;
  scopes?: readonly string[];
  extraAuthorizationParams?: Record<string, string>;
  http?: HttpClient;
  crypto?: CryptoAdapter;
  clock?: () => number;
  clockSkewMs?: number;
}

export interface SsoClient {
  snapshot(): SsoSnapshot;
  subscribe(listener: () => void): () => void;
  signIn(): Promise<SsoIdentity>;
  restore(): Promise<SsoIdentity | null>;
  refresh(): Promise<SsoIdentity>;
  signOut(): Promise<{ revoked: boolean }>;
  /** Abandon a sign-in that is waiting for the browser. */
  cancel(): void;
}

export function createSsoClient(options: SsoClientOptions): SsoClient {
  assertSecureEndpoint(options.endpoints.authorizationEndpoint, "authorization endpoint");
  assertSecureEndpoint(options.endpoints.tokenEndpoint, "token endpoint");
  if (options.endpoints.jwksUri) {
    assertSecureEndpoint(options.endpoints.jwksUri, "JWKS endpoint");
  }
  const clock = options.clock ?? Date.now;
  const http = options.http ?? createFetchHttpClient();
  const crypto = options.crypto ?? createWebCryptoAdapter();
  const vault: SessionVault = options.platform.vault ?? createMemoryVault();
  const skewMs = options.clockSkewMs ?? SESSION_EXPIRY_SKEW_MS;
  const jwks = createJwksCache(http, { clock });

  const listeners = new Set<() => void>();
  let current: SsoSnapshot = {
    status: "signed-out",
    ephemeral: !vault.persistent,
  };

  const ephemeral = (): boolean => !vault.persistent;
  function publish(next: Omit<SsoSnapshot, "ephemeral">): void {
    current = { ...next, ephemeral: ephemeral() };
    for (const listener of [...listeners]) listener();
  }

  let active: LoopbackListener | null = null;
  let inFlight: Promise<SsoIdentity> | null = null;

  function fail(cause: unknown, fallback: SsoErrorCode = "unsupported"): never {
    const error = asSsoError(cause, fallback);
    publish({ status: "error", error: viewOf(error) });
    throw error;
  }

  async function verifyTokens(
    idToken: string,
    nonce: string,
  ): Promise<{ subject: string; email?: string; name?: string }> {
    const decoded = decodeIdToken(idToken);
    if (!options.endpoints.jwksUri) {
      throw new SsoError("unsupported", "the provider advertises no JWKS");
    }
    const uri = options.endpoints.jwksUri;
    try {
      await verifyIdTokenSignature(decoded, await jwks.keysFor(uri));
    } catch (cause) {
      // A key rotation looks like a bad signature; refetch once before
      // refusing the token.
      if (!isSsoError(cause) || cause.code !== "signature_invalid") throw cause;
      await verifyIdTokenSignature(decoded, await jwks.keysFor(uri, { refresh: true }));
    }
    validateIdTokenClaims(decoded.claims, {
      issuer: options.endpoints.issuer,
      clientId: options.clientId,
      nonce,
      nowMs: clock(),
      clockSkewMs: options.clockSkewMs,
    });
    const claims = decoded.claims;
    return {
      subject: claims.sub,
      email: typeof claims.email === "string" ? claims.email : undefined,
      name: typeof claims.name === "string" ? claims.name : undefined,
    };
  }

  async function completeSignIn(
    listener: LoopbackListener,
    request: AuthorizationRequest,
  ): Promise<SsoIdentity> {
    const callback = await listener.next();
    const { code } = correlateCallback(
      parseAuthorizationCallback(callback.url),
      request.state,
    );
    publish({
      status: "exchanging",
      authorizationHost: request.authorizationHost,
    });

    const tokens = await exchangeAuthorizationCode(http, {
      tokenEndpoint: options.endpoints.tokenEndpoint,
      clientId: options.clientId,
      code,
      redirectUri: request.redirectUri,
      codeVerifier: request.verifier,
      clientSecret: options.clientSecret,
    });
    if (!tokens.idToken) {
      throw new SsoError("malformed_response", "token response carried no ID token");
    }
    const profile = await verifyTokens(tokens.idToken, request.nonce);
    const now = clock();
    const session: SsoSession = {
      issuer: options.endpoints.issuer,
      clientId: options.clientId,
      subject: profile.subject,
      email: profile.email,
      name: profile.name,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      idToken: tokens.idToken,
      tokenType: tokens.tokenType,
      scope: tokens.scope,
      issuedAt: now,
      expiresAt: now + tokens.expiresInSeconds * 1000,
    };
    await saveSession(vault, session);
    const identity = identityOf(session);
    publish({ status: "signed-in", identity });
    return identity;
  }

  async function signInInternal(): Promise<SsoIdentity> {
    let listener: LoopbackListener | null = null;
    try {
      listener = await options.platform.listen();
      active = listener;
      const request = await createAuthorizationRequest(
        {
          authorizationEndpoint: options.endpoints.authorizationEndpoint,
          clientId: options.clientId,
          redirectUri: listener.redirectUri,
          scopes: options.scopes,
          extraParams: options.extraAuthorizationParams,
        },
        crypto,
      );
      publish({
        status: "authorizing",
        authorizationHost: request.authorizationHost,
      });
      await options.platform.openExternal(request.url);
      return await completeSignIn(listener, request);
    } catch (cause) {
      const error = asSsoError(cause);
      if (error.code === "cancelled") {
        publish({ status: "signed-out" });
      } else {
        publish({ status: "error", error: viewOf(error) });
      }
      throw error;
    } finally {
      active = null;
      if (listener) await listener.close().catch(() => undefined);
    }
  }

  async function refreshInternal(session: SsoSession): Promise<SsoIdentity> {
    if (!session.refreshToken) {
      const error = new SsoError("session_expired", "no refresh token");
      await clearSession(vault).catch(() => undefined);
      publish({ status: "signed-out", notice: viewOf(error) });
      throw error;
    }
    try {
      const now = clock();
      const tokens = await refreshAccessToken(http, {
        tokenEndpoint: options.endpoints.tokenEndpoint,
        clientId: options.clientId,
        refreshToken: session.refreshToken,
        scopes: options.scopes,
        clientSecret: options.clientSecret,
      });
      const next: SsoSession = {
        ...session,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? session.refreshToken,
        idToken: tokens.idToken ?? session.idToken,
        tokenType: tokens.tokenType,
        scope: tokens.scope ?? session.scope,
        issuedAt: now,
        expiresAt: now + tokens.expiresInSeconds * 1000,
      };
      await saveSession(vault, next);
      const identity = identityOf(next);
      publish({ status: "signed-in", identity });
      return identity;
    } catch (cause) {
      // A transport failure is not proof the session is over; only the
      // provider's own rejection (`session_expired`) clears the store.
      const error = asSsoError(cause, "network");
      if (error.code === "session_expired") {
        await clearSession(vault).catch(() => undefined);
        publish({ status: "signed-out", notice: viewOf(error) });
      } else if (isSessionExpired(session, clock(), skewMs)) {
        // Expired and unrefreshable right now: keep the refresh token for a
        // later attempt, but do not present the stale session as usable.
        publish({ status: "signed-out", notice: viewOf(error) });
      } else {
        // The session is still valid; a failed refresh changed nothing.
        publish({
          status: "signed-in",
          identity: identityOf(session),
          notice: viewOf(error),
        });
      }
      throw error;
    }
  }

  return {
    snapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signIn() {
      if (inFlight) return inFlight;
      const run = signInInternal().finally(() => {
        inFlight = null;
      });
      inFlight = run;
      return run;
    },
    async restore() {
      let session: SsoSession | null;
      try {
        session = await loadSession(vault);
      } catch (cause) {
        return fail(cause, "storage_unavailable");
      }
      if (!session) {
        publish({ status: "signed-out" });
        return null;
      }
      if (!isSessionExpired(session, clock(), skewMs)) {
        const identity = identityOf(session);
        publish({ status: "signed-in", identity });
        return identity;
      }
      if (!session.refreshToken) {
        await clearSession(vault).catch(() => undefined);
        publish({ status: "signed-out" });
        return null;
      }
      try {
        return await refreshInternal(session);
      } catch (cause) {
        const error = asSsoError(cause, "session_expired");
        if (error.code === "network") {
          // Keep the refresh token; the next attempt can succeed.
          publish({ status: "signed-out", notice: viewOf(error) });
        }
        return null;
      }
    },
    async refresh() {
      let session: SsoSession | null;
      try {
        session = await loadSession(vault);
      } catch (cause) {
        return fail(cause, "storage_unavailable");
      }
      if (!session) {
        return fail(new SsoError("not_signed_in", "no stored session"));
      }
      return refreshInternal(session);
    },
    async signOut() {
      const session = await loadSession(vault).catch(() => null);
      let revoked = false;
      if (session && options.endpoints.endSessionEndpoint) {
        try {
          const response = await http.send({
            url: options.endpoints.endSessionEndpoint,
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
            },
            body: new URLSearchParams({
              client_id: options.clientId,
              ...(session.idToken ? { id_token_hint: session.idToken } : {}),
            }).toString(),
            redirect: "manual",
          });
          revoked = response.ok;
        } catch {
          // A provider that cannot be reached must not block local sign-out.
          revoked = false;
        }
      }
      try {
        await clearSession(vault);
      } catch (cause) {
        return fail(cause, "storage_unavailable");
      }
      publish({ status: "signed-out" });
      return { revoked };
    },
    cancel() {
      active?.cancel(new SsoError("cancelled", "sign-in was cancelled"));
    },
  };
}

/** True when `cause` is one of this flow's errors (kept for callers). */
export function isSignInError(cause: unknown): cause is SsoError {
  return isSsoError(cause);
}

export { endpointHost, isSessionExpired };

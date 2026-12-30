/**
 * OAuth 2.0 sign-in: authorisation-code flow with PKCE for GitHub and Google.
 *
 * Start routes mint a single-use `state` (and PKCE verifier), pin the state to
 * the browser with a short-lived HttpOnly cookie, and send the browser to the
 * provider. The callback verifies the state, exchanges the code, requires a
 * provider-verified email, then links or creates the account and issues a
 * session through exactly the same code path password login uses.
 */

import type { RequestContext } from "../http/context.ts";
import { badRequest, forbidden, notFound, tooManyRequests } from "../http/errors.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import { serializeCookie } from "../http/cookies.ts";
import { encryptSecret, newId, sha256Hex } from "../lib/crypto.ts";
import type { UserRow } from "../types.ts";
import { oauthProvider } from "../config.ts";
import { oidcEnabled } from "./oidc-config.ts";
import { samlEnabled } from "./saml-config.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "./sessions.ts";
import { NO_PASSWORD_HASH } from "./passwords.ts";
import {
  OAUTH_PROVIDERS,
  OAUTH_SCOPES,
  OAUTH_STATE_COOKIE,
  buildAuthorizeUrl,
  exchangeCode,
  fetchProfile,
  mintPkce,
  mintState,
  providerEnabled,
  redirectUriFor,
  safeRedirectPath,
  type OAuthProfile,
} from "./oauth.ts";
import type { AppContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";

const START_LIMIT = 20;
const START_WINDOW_MS = 60_000;

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

/** Where the browser lands after a successful callback. */
function successTarget(config: AppConfig): string {
  return config.oauth.successPath ?? (config.staticDir ? "/" : "/api/v1/auth/me");
}

function stateCookie(config: AppConfig, state: string, maxAgeSeconds: number): string {
  return serializeCookie(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "Lax",
    path: "/api/auth",
    maxAgeSeconds,
  });
}

function redirect(request: RequestContext, location: string, cookies: string[] = []): undefined {
  if (cookies.length > 0) request.res.setHeader("set-cookie", cookies);
  request.res.writeHead(303, { location, "cache-control": "no-store", "content-length": 0 });
  request.res.end();
  return undefined;
}

function uniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

/**
 * Resolve the account a verified provider profile belongs to: an existing
 * identity wins, then a verified-email match is attached, then a new account.
 * Every path ends with exactly one user and one identity row.
 */
export function resolveAccount(
  repo: Repository,
  providerId: string,
  profile: OAuthProfile,
  nowIso: string,
): { user: UserRow; linked: boolean; created: boolean } {
  const identity = repo.identityByProvider(providerId, profile.providerUserId);
  if (identity) {
    const user = repo.userById(identity.userId);
    if (user) {
      repo.touchIdentity(identity.id, nowIso);
      return { user, linked: false, created: false };
    }
  }

  let user = repo.userByEmail(profile.email);
  let created = false;
  if (!user) {
    try {
      user = repo.createUser({
        id: newId("usr"),
        email: profile.email,
        name: profile.displayName,
        passwordHash: NO_PASSWORD_HASH,
        createdAt: nowIso,
      });
      created = true;
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
      user = repo.userByEmail(profile.email);
    }
  }
  if (!user) throw forbidden("Could not resolve an account for this identity");

  if (!repo.identityByProvider(providerId, profile.providerUserId)) {
    try {
      repo.createIdentity({
        id: newId("oid"),
        userId: user.id,
        provider: providerId,
        providerUserId: profile.providerUserId,
        email: profile.email,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        createdAt: nowIso,
      });
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
    }
  }
  return { user, linked: !created, created };
}

export function registerOAuthRoutes(router: Router, ctx: AppContext): void {
  const starts = new SlidingWindowLimiter(START_LIMIT, START_WINDOW_MS);

  /** Which sign-in methods this deployment can actually offer right now. */
  router.get("/api/v1/auth/providers", async () => ({
    body: {
      github: providerEnabled(ctx.config, "github"),
      google: providerEnabled(ctx.config, "google"),
      oidc: oidcEnabled(ctx.config.oidc),
      saml: samlEnabled(ctx.config.saml),
      password: true,
    },
  }));

  for (const providerId of OAUTH_PROVIDERS) {
    router.get(`/api/auth/${providerId}`, async (request) => {
      if (!providerEnabled(request.config, providerId)) {
        throw notFound(`The ${providerId} provider is not configured on this deployment`);
      }
      if (!starts.take(clientIp(request), request.now().getTime())) {
        throw tooManyRequests("Too many sign-in attempts; try again in a minute");
      }

      const now = request.now();
      const state = mintState();
      const pkce = mintPkce();
      const redirectUri = redirectUriFor(request.config, providerId, {
        headers: request.req.headers as Record<string, string | string[] | undefined>,
      });
      const ttlSeconds = request.config.oauth.stateTtlSeconds;

      request.repo.pruneOAuthStates(now.toISOString());
      request.repo.createOAuthState({
        stateHash: sha256Hex(state),
        provider: providerId,
        codeVerifier: pkce.verifier,
        redirectUri,
        redirectAfter: safeRedirectPath(request.query.redirect),
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      });

      const location = buildAuthorizeUrl({
        provider: oauthProvider(request.config, providerId),
        providerId,
        state,
        challenge: pkce.challenge,
        redirectUri,
      });
      return redirect(request, location, [stateCookie(request.config, state, ttlSeconds)]);
    });

    router.get(`/api/auth/callback/${providerId}`, async (request) => {
      if (request.query.error) throw badRequest("The provider declined the sign-in request");

      const code = request.query.code;
      const state = request.query.state;
      if (!code || !state) throw badRequest('Callback requires "code" and "state"');

      // The state must belong to this browser: the cookie proves it.
      const cookieState = request.cookies[OAUTH_STATE_COOKIE];
      if (!cookieState || cookieState !== state) {
        throw badRequest("OAuth state does not match this browser session");
      }
      if (!providerEnabled(request.config, providerId)) {
        throw notFound(`The ${providerId} provider is not configured on this deployment`);
      }

      const now = request.now();
      const consumed = request.repo.consumeOAuthState(sha256Hex(state), now.toISOString());
      if (!consumed) throw badRequest("OAuth state is unknown, already used or expired");
      if (consumed.provider !== providerId) throw badRequest("OAuth state was issued for another provider");

      const accessToken = await exchangeCode({
        config: request.config,
        providerId,
        code,
        codeVerifier: consumed.codeVerifier,
        redirectUri: consumed.redirectUri,
      });
      const profile = await fetchProfile({ config: request.config, providerId, accessToken });

      const nowIso = now.toISOString();
      const { user } = resolveAccount(request.repo, providerId, profile, nowIso);
      request.repo.markUserLogin(user.id, nowIso);

      // GitHub's OAuth token is the credential the repo picker / import / PR
      // routes use. It is encrypted with DIRGHA_MASTER_KEY before it ever
      // touches SQLite; a deployment without a master key simply stays
      // disconnected rather than storing a plaintext token.
      if (providerId === "github" && request.config.masterKey) {
        try {
          request.repo.saveOAuthToken({
            userId: user.id,
            provider: "github",
            tokenCiphertext: encryptSecret(accessToken, request.config.masterKey),
            scope: OAUTH_SCOPES.github,
            createdAt: nowIso,
          });
        } catch (error) {
          console.error(`[oauth] could not store the GitHub token: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      const issued = issueSession({
        repo: request.repo,
        config: request.config,
        userId: user.id,
        userAgent: userAgentOf(request.req.headers["user-agent"]),
        now,
      });

      return redirect(
        request,
        safeRedirectPath(consumed.redirectAfter) ?? successTarget(request.config),
        [
          sessionCookie(request.config, issued.token),
          csrfCookie(request.config, issued.csrfToken),
          stateCookie(request.config, "", 0),
        ],
      );
    });
  }
}

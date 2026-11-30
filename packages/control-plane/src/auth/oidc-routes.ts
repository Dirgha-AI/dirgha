/**
 * Enterprise SSO: a generic OpenID Connect relying party.
 *
 * Three endpoints and one shared provider object. The start route mints a
 * single-use `state` and PKCE verifier plus a `nonce`, pins the state to the
 * browser with an HttpOnly cookie, and redirects. The callback verifies all of
 * it, requires a verified email, maps group claims to a workspace role, then
 * issues the session through exactly the path password and OAuth login use.
 * Back-channel logout is offered only when the provider advertises it.
 *
 * Nothing here is vendor-specific: every endpoint comes from the discovery
 * document, so the same code runs against Keycloak, Entra ID and Okta.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { AppConfig } from "../config.ts";
import { ApiError, badRequest, notFound, tooManyRequests } from "../http/errors.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import { serializeCookie } from "../http/cookies.ts";
import { newId, randomToken, sha256Hex } from "../lib/crypto.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "./sessions.ts";
import { OAUTH_STATE_COOKIE, mintPkce, mintState, redirectBase, safeRedirectPath } from "./oauth.ts";
import { resolveAccount } from "./oauth-routes.ts";
import { OidcProvider, type OidcDiscovery } from "./oidc-discovery.ts";
import { emailIsVerified, readGroups, verifyIdToken, verifyLogoutToken } from "./oidc-tokens.ts";
import { applyRoleMapping, mapGroupsToRole } from "./oidc-roles.ts";
import type { OAuthProfile } from "./oauth.ts";

export const OIDC_CALLBACK_PATH = "/api/auth/callback/oidc";
const OIDC_EXCHANGE_TIMEOUT_MS = 10_000;
const OIDC_NONCE_BYTES = 32;
const NAME_MAX_LENGTH = 120;
const START_LIMIT = 20;
const START_WINDOW_MS = 60_000;

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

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

/** `OIDC_REDIRECT_URI` when pinned, else this deployment's own callback origin. */
function oidcRedirectUri(config: AppConfig, request: RequestContext): string {
  if (config.oidc.redirectUri) return config.oidc.redirectUri;
  const headers = request.req.headers as Record<string, string | string[] | undefined>;
  return `${redirectBase(config, { headers })}${OIDC_CALLBACK_PATH}`;
}

/** Scopes the operator asked for, always with `openid` — without it there is no ID token. */
export function oidcScopes(config: AppConfig): string {
  const requested = config.oidc.scopes.split(/\s+/).map((scope) => scope.trim()).filter(Boolean);
  return [...new Set(["openid", ...requested])].join(" ");
}

export function buildOidcAuthorizeUrl(input: {
  document: OidcDiscovery;
  clientId: string;
  redirectUri: string;
  scopes: string;
  state: string;
  nonce: string;
  challenge: string;
}): string {
  const url = new URL(input.document.authorizationEndpoint);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes);
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Provider error codes are echoed back for diagnosis; anything odd is dropped. */
function sanitizeProviderCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(value) ? value : undefined;
}

/**
 * Redeem the authorisation code with the PKCE verifier. Confidential clients
 * use `client_secret_basic` when the provider advertises it ahead of
 * `client_secret_post`, which is what Entra ID and Okta prefer.
 */
async function exchangeCode(input: {
  document: OidcDiscovery;
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<string> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
  });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  const basic = input.document.tokenAuthMethods.includes("client_secret_basic");
  const post = input.document.tokenAuthMethods.includes("client_secret_post");
  if (basic && !post) {
    headers.authorization = `Basic ${Buffer.from(`${input.clientId}:${input.clientSecret}`, "utf8").toString("base64")}`;
  } else {
    form.set("client_id", input.clientId);
    form.set("client_secret", input.clientSecret);
  }

  let response: Response;
  try {
    response = await fetch(input.document.tokenEndpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: AbortSignal.timeout(OIDC_EXCHANGE_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    throw new ApiError(502, "oidc_provider_unavailable", `The token endpoint is unreachable (${reason})`);
  }

  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = record(text.length > 0 ? JSON.parse(text) : undefined);
  } catch {
    throw new ApiError(502, "oidc_provider_unavailable", "The token endpoint returned a non-JSON response");
  }
  const idToken = typeof body.id_token === "string" ? body.id_token : undefined;
  if (!response.ok || !idToken) {
    const providerError = sanitizeProviderCode(body.error);
    throw new ApiError(
      400,
      "oidc_exchange_failed",
      "The provider rejected the authorisation code",
      providerError ? { providerError } : { status: response.status },
    );
  }
  return idToken;
}

/** Preferred display name from the claims the standard scopes supply. */
function displayName(claims: Record<string, unknown>, email: string): string {
  for (const claim of ["name", "preferred_username", "given_name"]) {
    const value = claims[claim];
    if (typeof value === "string" && value.trim().length > 0) return value.trim().slice(0, NAME_MAX_LENGTH);
  }
  return email.slice(0, email.indexOf("@")).slice(0, NAME_MAX_LENGTH);
}

export function registerOidcRoutes(router: Router, ctx: AppContext): void {
  const provider = new OidcProvider(ctx.config.oidc);
  const starts = new SlidingWindowLimiter(START_LIMIT, START_WINDOW_MS);

  router.get("/api/auth/oidc", async (request) => {
    if (!provider.enabled) {
      throw notFound("The OIDC provider is not configured on this deployment");
    }
    if (!starts.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many sign-in attempts; try again in a minute");
    }
    const clientId = request.config.oidc.clientId as string;
    const now = request.now();
    const document = await provider.discovery(now.getTime());

    const state = mintState();
    const pkce = mintPkce();
    const nonce = randomToken(OIDC_NONCE_BYTES);
    const redirectUri = oidcRedirectUri(request.config, request);
    const ttlSeconds = request.config.oauth.stateTtlSeconds;

    request.repo.pruneOAuthStates(now.toISOString());
    request.repo.createOAuthState({
      stateHash: sha256Hex(state),
      provider: "oidc",
      codeVerifier: pkce.verifier,
      redirectUri,
      redirectAfter: safeRedirectPath(request.query.redirect),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      nonce,
    });

    const location = buildOidcAuthorizeUrl({
      document,
      clientId,
      redirectUri,
      scopes: oidcScopes(request.config),
      state,
      nonce,
      challenge: pkce.challenge,
    });
    return redirect(request, location, [stateCookie(request.config, state, ttlSeconds)]);
  });

  router.get(OIDC_CALLBACK_PATH, async (request) => {
    if (request.query.error) {
      const providerError = sanitizeProviderCode(request.query.error);
      throw new ApiError(
        400,
        "oidc_provider_refused",
        "The provider declined the sign-in request",
        providerError ? { providerError } : undefined,
      );
    }
    if (!provider.enabled) {
      throw notFound("The OIDC provider is not configured on this deployment");
    }

    const code = request.query.code;
    const state = request.query.state;
    if (!code || !state) throw badRequest('Callback requires "code" and "state"');

    // The state must belong to this browser: the cookie proves possession.
    const cookieState = request.cookies[OAUTH_STATE_COOKIE];
    if (!cookieState || cookieState !== state) {
      throw badRequest("OIDC state does not match this browser session");
    }

    const now = request.now();
    const consumed = request.repo.consumeOAuthState(sha256Hex(state), now.toISOString());
    if (!consumed) throw badRequest("OIDC state is unknown, already used or expired");
    if (consumed.provider !== "oidc") throw badRequest("OIDC state was issued for another provider");
    if (!consumed.nonce) throw badRequest("OIDC state carries no nonce");

    const clientId = request.config.oidc.clientId as string;
    const document = await provider.discovery(now.getTime());
    const idToken = await exchangeCode({
      document,
      clientId,
      clientSecret: request.config.oidc.clientSecret as string,
      code,
      codeVerifier: consumed.codeVerifier,
      redirectUri: consumed.redirectUri,
    });

    const claims = await verifyIdToken({
      token: idToken,
      provider,
      discovery: document,
      clientId,
      nonce: consumed.nonce,
      nowMs: now.getTime(),
    });

    const rawEmail = claims.email;
    const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    if (email.length === 0 || email.length > 254 || !email.includes("@")) {
      throw new ApiError(403, "oidc_email_missing", "The ID token carries no usable email address");
    }
    if (!emailIsVerified(claims, request.config.oidc.emailVerifiedClaim)) {
      throw new ApiError(403, "oauth_email_unverified", "The provider did not report a verified email address");
    }

    // Refuse a misconfigured SSO workspace before the account is created.
    if (request.config.oidc.workspaceSlug) {
      const slug = request.config.oidc.workspaceSlug;
      if (!request.repo.workspaceBySlug(slug) && !request.repo.workspaceById(slug)) {
        throw new ApiError(409, "oidc_workspace_missing", `OIDC_WORKSPACE "${slug}" does not name a workspace`);
      }
    }

    const profile: OAuthProfile = {
      // Scoped by issuer: two IdPs may both claim subject "1".
      providerUserId: `${document.issuer}#${claims.sub}`,
      email,
      displayName: displayName(claims, email),
      avatarUrl: typeof claims.picture === "string" ? claims.picture : null,
    };

    const nowIso = now.toISOString();
    const { user } = resolveAccount(request.repo, "oidc", profile, nowIso);
    const mapping = mapGroupsToRole(readGroups(claims, request.config.oidc.groupClaim), request.config.oidc);
    applyRoleMapping({ repo: request.repo, config: request.config.oidc, userId: user.id, mapping, nowIso });
    request.repo.markUserLogin(user.id, nowIso);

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

  /**
   * OIDC Back-Channel Logout 1.0. The provider posts a signed logout token when
   * the user ends the session up there; we revoke every session we issued to
   * that subject and record the event. Endpoints that do not advertise the
   * capability get a 404 rather than a silent success.
   */
  router.post("/api/auth/backchannel/oidc", async (request) => {
    if (!provider.enabled) {
      throw notFound("The OIDC provider is not configured on this deployment");
    }
    const document = await provider.discovery(request.now().getTime());
    if (!document.backchannelLogoutSupported) {
      throw notFound("This provider does not advertise back-channel logout");
    }

    const body = record(request.body);
    const token = typeof body.logout_token === "string" ? body.logout_token : undefined;
    if (!token) throw badRequest('Back-channel logout requires a "logout_token" parameter');

    const now = request.now();
    const claims = await verifyLogoutToken({
      token,
      provider,
      discovery: document,
      clientId: request.config.oidc.clientId as string,
      nowMs: now.getTime(),
    });

    const subject = claims.sub ? `${document.issuer}#${claims.sub}` : null;
    // Claim the jti BEFORE revoking sessions so a replayed logout_token cannot
    // revoke sessions created after the initial logout.
    const accepted = request.repo.recordOidcLogout({
      id: newId("olog"),
      issuer: document.issuer,
      subject,
      sessionId: claims.sid ?? null,
      jwtId: claims.jti,
      revokedSessions: 0,
      receivedAt: now.toISOString(),
    });
    if (accepted) {
      const identity = subject ? request.repo.identityByProvider("oidc", subject) : undefined;
      const revoked = identity ? request.repo.revokeAllSessions(identity.userId, now.toISOString()) : 0;
      if (revoked > 0) {
        request.repo.updateOidcLogoutRevokedCount(claims.jti, revoked);
      }
    }

    request.res.writeHead(200, { "cache-control": "no-store", "content-length": 0 });
    request.res.end();
    return undefined;
  });
}

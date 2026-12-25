/**
 * SAML 2.0 service-provider routes.
 *
 *   GET  /api/auth/saml/metadata   SP metadata (EntityDescriptor XML)
 *   GET  /api/auth/saml            AuthnRequest redirect (HTTP-Redirect binding)
 *   POST /api/auth/saml/acs        Assertion Consumer Service (HTTP-POST binding)
 *
 * The start route stores a single-use RelayState bound to the browser cookie
 * and to the AuthnRequest ID (in `oauth_states.nonce`). The ACS consumes that
 * state, validates the signed Response/Assertion, claims the assertion ID
 * once, resolves the account and issues a session through the same path as
 * password and OIDC login. The state cookie is SameSite=None when
 * `DIRGHA_SECURE_COOKIES=1` so a cross-site IdP POST carries it; local HTTP
 * development keeps SameSite=Lax.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import type { AppConfig } from "../config.ts";
import { ApiError, badRequest, notFound, tooManyRequests } from "../http/errors.ts";
import { limiterFor } from "../http/rate-limit.ts";
import { serializeCookie } from "../http/cookies.ts";
import { randomToken, sha256Hex } from "../lib/crypto.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "./sessions.ts";
import { OAUTH_STATE_COOKIE, safeRedirectPath, type OAuthProfile } from "./oauth.ts";
import { resolveAccount } from "./oauth-routes.ts";
import { applyRoleMapping, mapGroupsToRole } from "./oidc-roles.ts";
import { SamlProvider } from "./saml-config.ts";
import { buildAuthnRequestXml, buildSamlRedirectUrl, buildSpMetadataXml, validateSamlResponse } from "./saml.ts";
import { XmlSecurityError, decodeBase64Strict } from "./saml-xml.ts";

export const SAML_METADATA_PATH = "/api/auth/saml/metadata";
export const SAML_START_PATH = "/api/auth/saml";
export const SAML_ACS_PATH = "/api/auth/saml/acs";

const START_LIMIT = 20;
const START_WINDOW_MS = 60_000;
const ACS_LIMIT = 60;
const ACS_WINDOW_MS = 60_000;
const REQUEST_ID_BYTES = 16;
const RELAY_STATE_BYTES = 32;
const MAX_SAML_RESPONSE_BYTES = 1024 * 1024;

function clientIp(request: RequestContext): string {
  return request.req.socket.remoteAddress ?? "unknown";
}

function successTarget(config: AppConfig): string {
  return config.oauth.successPath ?? (config.staticDir ? "/" : "/api/v1/auth/me");
}

function samlStateCookie(config: AppConfig, state: string, maxAgeSeconds: number): string {
  return serializeCookie(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: config.secureCookies ? "None" : "Lax",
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

function decodeSamlResponse(raw: string): string {
  let bytes: Buffer;
  try {
    bytes = decodeBase64Strict(raw, "SAMLResponse");
  } catch (error) {
    if (error instanceof XmlSecurityError) {
      throw new ApiError(400, "saml_response_invalid", "SAMLResponse is not valid base64", { reason: "malformed_base64" });
    }
    throw error;
  }
  if (bytes.byteLength > MAX_SAML_RESPONSE_BYTES) {
    throw new ApiError(400, "saml_response_invalid", "SAMLResponse exceeds the size limit", { reason: "too_large" });
  }
  return bytes.toString("utf8");
}

export function registerSamlRoutes(router: Router, ctx: AppContext): void {
  const provider = new SamlProvider(ctx.config.saml);
  const starts = limiterFor(ctx, "auth.saml.start", START_LIMIT, START_WINDOW_MS);
  const acs = limiterFor(ctx, "auth.saml.acs", ACS_LIMIT, ACS_WINDOW_MS);

  router.get(SAML_METADATA_PATH, async (request) => {
    if (!provider.enabled) {
      throw notFound("The SAML provider is not configured on this deployment");
    }
    const xml = buildSpMetadataXml({
      entityId: request.config.saml.entityId as string,
      acsUrl: request.config.saml.acsUrl as string,
    });
    return new Response(xml, {
      status: 200,
      headers: { "content-type": "application/samlmetadata+xml; charset=utf-8" },
    });
  });

  router.get(SAML_START_PATH, async (request) => {
    if (!provider.enabled) {
      throw notFound("The SAML provider is not configured on this deployment");
    }
    if (!starts.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many sign-in attempts; try again in a minute");
    }
    const now = request.now();
    const metadata = await provider.metadata(now.getTime());
    await provider.certificates(now.getTime());
    const requestId = `_${randomToken(REQUEST_ID_BYTES)}`;
    const relayState = randomToken(RELAY_STATE_BYTES);
    const ttlSeconds = request.config.oauth.stateTtlSeconds;

    request.repo.pruneOAuthStates(now.toISOString());
    request.repo.createOAuthState({
      stateHash: sha256Hex(relayState),
      provider: "saml",
      codeVerifier: "",
      redirectUri: request.config.saml.acsUrl as string,
      redirectAfter: safeRedirectPath(request.query.redirect),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      nonce: requestId,
    });

    const requestXml = buildAuthnRequestXml({
      id: requestId,
      issueInstant: now.toISOString(),
      destination: metadata.ssoUrl,
      acsUrl: request.config.saml.acsUrl as string,
      entityId: request.config.saml.entityId as string,
    });
    const location = buildSamlRedirectUrl({ ssoUrl: metadata.ssoUrl, requestXml, relayState });
    return redirect(request, location, [samlStateCookie(request.config, relayState, ttlSeconds)]);
  });

  router.post(SAML_ACS_PATH, async (request) => {
    if (!provider.enabled) {
      throw notFound("The SAML provider is not configured on this deployment");
    }
    if (!acs.take(clientIp(request), request.now().getTime())) {
      throw tooManyRequests("Too many SAML responses; try again in a minute");
    }
    const body = isRecord(request.body) ? request.body : {};
    const samlResponse = typeof body.SAMLResponse === "string" ? body.SAMLResponse : undefined;
    const relayState = typeof body.RelayState === "string" ? body.RelayState : undefined;
    if (!samlResponse || !relayState) {
      throw badRequest('SAML callback requires "SAMLResponse" and "RelayState"');
    }
    const cookieState = request.cookies[OAUTH_STATE_COOKIE];
    if (!cookieState || cookieState !== relayState) {
      throw badRequest("SAML RelayState does not match this browser session");
    }

    const now = request.now();
    const consumed = request.repo.consumeOAuthState(sha256Hex(relayState), now.toISOString());
    if (!consumed) throw badRequest("SAML state is unknown, already used or expired");
    if (consumed.provider !== "saml") throw badRequest("SAML state was issued for another provider");
    if (!consumed.nonce) throw badRequest("SAML state carries no request id");

    const metadata = await provider.metadata(now.getTime());
    const certificates = await provider.certificates(now.getTime());
    const xml = decodeSamlResponse(samlResponse);
    const validated = validateSamlResponse({
      xml,
      config: request.config.saml,
      metadata,
      certificates,
      requestId: consumed.nonce,
      nowMs: now.getTime(),
    });

    const nowIso = now.toISOString();
    const claimed = request.repo.claimSamlAssertion({
      assertionId: validated.assertionId,
      issuer: validated.issuer,
      subject: validated.nameId,
      expiresAt: validated.expiresAt,
      consumedAt: nowIso,
    });
    if (!claimed) {
      throw new ApiError(401, "saml_assertion_replayed", "The SAML assertion has already been used");
    }

    const workspaceSlug = request.config.saml.workspaceSlug;
    if (workspaceSlug) {
      if (!request.repo.workspaceBySlug(workspaceSlug) && !request.repo.workspaceById(workspaceSlug)) {
        throw new ApiError(409, "saml_workspace_missing", `SAML_WORKSPACE "${workspaceSlug}" does not name a workspace`);
      }
    }

    const profile: OAuthProfile = {
      providerUserId: `${metadata.entityId}#${validated.nameId}`,
      email: validated.email,
      displayName: validated.displayName,
      avatarUrl: null,
    };
    const { user } = resolveAccount(request.repo, "saml", profile, nowIso);
    const mapping = mapGroupsToRole(validated.groups, request.config.saml);
    applyRoleMapping({
      repo: request.repo,
      config: request.config.saml,
      userId: user.id,
      mapping,
      nowIso,
      workspaceMissingCode: "saml_workspace_missing",
    });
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
        samlStateCookie(request.config, "", 0),
      ],
    );
  });
}

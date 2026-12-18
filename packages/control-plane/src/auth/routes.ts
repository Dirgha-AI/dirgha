/**
 * Auth (register, login, logout, me, sessions, CSRF).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest, conflict, tooManyRequests, unauthorized } from "../http/errors.ts";
import { requireCsrf, requireIdentity } from "../http/guards.ts";
import { newId } from "../lib/crypto.ts";
import type { Identity, PublicUser, UserRow, WorkspaceMembershipView } from "../types.ts";
import { beginMfaChallenge, registerMfaRoutes, userMfa } from "./mfa.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "./passwords.ts";
import {
  clearSessionCookies,
  csrfCookie,
  issueSession,
  revokeSession,
  sessionCookie,
  userAgentOf,
} from "./sessions.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const LOGIN_ATTEMPT_LIMIT = 10;
const LOGIN_ATTEMPT_WINDOW_MS = 60_000;

function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw badRequest("Enter a valid email address");
  }
  return email;
}

/** Passwords are never trimmed: leading and trailing spaces are part of the secret. */
function rawPassword(body: unknown, field: string): string {
  const value = isRecord(body) ? body[field] : undefined;
  if (typeof value !== "string" || value.length === 0) throw badRequest(`Field "${field}" is required`);
  return value;
}

function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function invalidCredentials(): ApiError {
  return new ApiError(401, "invalid_credentials", "Email or password is incorrect");
}

function clientIp(ctx: RequestContext): string {
  return ctx.req.socket.remoteAddress ?? "unknown";
}

/** Workspaces the caller can see: memberships for a session, the bound one for a token. */
function visibleWorkspaces(ctx: RequestContext, identity: Identity): WorkspaceMembershipView[] {
  if (identity.kind !== "token") return ctx.repo.listWorkspacesForUser(identity.userId);
  if (!identity.workspaceId) return [];
  const workspace = ctx.repo.workspaceById(identity.workspaceId);
  if (!workspace || !identity.role) return [];
  return [{ ...workspace, role: identity.role }];
}

export function registerAuthRoutes(router: Router, ctx: AppContext): void {
  /** Failed login timestamps per email+IP, scoped to this app instance. */
  const loginFailures = new Map<string, number[]>();

  router.post("/api/v1/auth/register", async (request) => {
    const email = normalizeEmail(requireString(request.body, "email", { maxLength: 254 }));
    const password = rawPassword(request.body, "password");
    assertPasswordPolicy(password);
    const providedName = optionalString(request.body, "name");
    if (providedName && providedName.length > 120) throw badRequest('Field "name" exceeds 120 characters');
    const name = providedName ?? email.slice(0, email.indexOf("@"));

    if (request.repo.userByEmail(email)) throw conflict("An account with this email already exists");

    const now = request.now();
    const nowIso = now.toISOString();
    let user: UserRow;
    try {
      user = request.repo.createUser({
        id: newId("usr"),
        email,
        name,
        passwordHash: hashPassword(password),
        createdAt: nowIso,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
        throw conflict("An account with this email already exists");
      }
      throw error;
    }
    request.repo.markUserLogin(user.id, nowIso);

    const issued = issueSession({
      repo: request.repo,
      config: request.config,
      userId: user.id,
      userAgent: userAgentOf(request.req.headers["user-agent"]),
      now,
    });
    request.res.setHeader("set-cookie", [
      sessionCookie(request.config, issued.token),
      csrfCookie(request.config, issued.csrfToken),
    ]);

    return {
      status: 201,
      body: {
        user: toPublicUser({ ...user, lastLoginAt: nowIso }),
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/login", async (request) => {
    const email = normalizeEmail(requireString(request.body, "email", { maxLength: 254 }));
    const password = rawPassword(request.body, "password");

    const now = request.now();
    const limitKey = `${email}|${clientIp(request)}`;
    const recent = (loginFailures.get(limitKey) ?? []).filter(
      (at) => now.getTime() - at < LOGIN_ATTEMPT_WINDOW_MS,
    );
    if (recent.length >= LOGIN_ATTEMPT_LIMIT) {
      loginFailures.set(limitKey, recent);
      throw tooManyRequests("Too many failed login attempts; try again in a minute");
    }

    const found = request.repo.userByEmail(email);
    if (!found || !verifyPassword(password, found.passwordHash)) {
      recent.push(now.getTime());
      loginFailures.set(limitKey, recent);
      throw invalidCredentials();
    }
    loginFailures.delete(limitKey);

    // A second factor is required before any session exists. The challenge is
    // single use and short lived; the password step itself sets no cookie.
    if (userMfa(request.repo, found.id)?.enabled) {
      const challenge = beginMfaChallenge(request.repo, found.id, now);
      return { body: { mfaRequired: true, mfaToken: challenge.mfaToken } };
    }

    const nowIso = now.toISOString();
    request.repo.markUserLogin(found.id, nowIso);
    const issued = issueSession({
      repo: request.repo,
      config: request.config,
      userId: found.id,
      userAgent: userAgentOf(request.req.headers["user-agent"]),
      now,
    });
    request.res.setHeader("set-cookie", [
      sessionCookie(request.config, issued.token),
      csrfCookie(request.config, issued.csrfToken),
    ]);

    return {
      body: {
        user: toPublicUser({ ...found, lastLoginAt: nowIso }),
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      },
    };
  });

  router.post("/api/v1/auth/logout", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    if (identity.kind === "session" && identity.sessionId) {
      revokeSession(request.repo, identity.sessionId, request.now());
    }
    request.res.setHeader("set-cookie", clearSessionCookies(request.config));
    return { status: 204 };
  });

  router.get("/api/v1/auth/me", async (request) => {
    const identity = requireIdentity(request);
    const user = request.repo.userById(identity.userId);
    if (!user) throw unauthorized();
    return {
      body: {
        user: toPublicUser(user),
        workspaces: visibleWorkspaces(request, identity),
      },
    };
  });

  // Enroll/activate/status/disable and the second login step live beside the
  // TOTP helpers they use; this module owns the password step that gates them.
  registerMfaRoutes(router, ctx);
}

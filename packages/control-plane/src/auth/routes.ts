/**
 * Auth (register, login, logout, me, sessions, CSRF).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import { DEFAULT_LOGIN_LOCKOUT } from "../config.ts";
import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../http/errors.ts";
import { approvalStepUpConfig, stepUpStatus } from "../approvals/step-up.ts";
import { createApprovalStepUpLockout } from "../approvals/stepup-lockout.ts";
import {
  LoginLockout,
  emailLockoutKey,
  ipLockoutKey,
  repositoryLoginLockoutStore,
  type LockoutVerdict,
} from "./lockout.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { limiterFor } from "../http/rate-limit.ts";
import { newId } from "../lib/crypto.ts";
import type { Identity, PublicUser, UserRow, WorkspaceMembershipView } from "../types.ts";
import {
  beginMfaChallenge,
  decryptMfaSecret,
  registerMfaRoutes,
  touchUserMfaStep,
  userMfa,
  verifyTotp,
} from "./mfa.ts";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "./passwords.ts";
import { registerWebAuthnRoutes } from "./webauthn.ts";
import {
  clearSessionCookies,
  csrfCookie,
  issueSession,
  revokeSession,
  sessionCookie,
  userAgentOf,
} from "./sessions.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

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

/** A 429 with `Retry-After`; the header is set before the error is thrown. */
function lockoutError(request: RequestContext, verdict: LockoutVerdict): ApiError {
  request.res.setHeader("retry-after", String(verdict.retryAfterSeconds));
  const unavailable = verdict.reason === "store_unavailable";
  return new ApiError(
    429,
    unavailable ? "lockout_unavailable" : "account_locked",
    unavailable
      ? "Login lockout state is unavailable; refusing the attempt"
      : "Too many failed login attempts; try again later",
    { retryAfterSeconds: verdict.retryAfterSeconds },
  );
}

export function registerAuthRoutes(router: Router, ctx: AppContext): void {
  const lockoutConfig = ctx.config.loginLockout ?? DEFAULT_LOGIN_LOCKOUT;
  const loginLockout =
    ctx.loginLockout ??
    (ctx.loginLockout = new LoginLockout(lockoutConfig, {
      store: repositoryLoginLockoutStore(ctx.repo),
    }));
  const approvalStepUpLockout =
    ctx.approvalStepUpLockout ?? (ctx.approvalStepUpLockout = createApprovalStepUpLockout(ctx.config, ctx.repo));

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
    const nowMs = now.getTime();
    const emailKey = emailLockoutKey(email);
    const ipKey = ipLockoutKey(clientIp(request));

    if (lockoutConfig.enabled) {
      const verdicts = [loginLockout.check(emailKey, nowMs), loginLockout.check(ipKey, nowMs)];
      const locked = verdicts
        .filter((verdict) => verdict.locked)
        .sort((left, right) => right.retryAfterSeconds - left.retryAfterSeconds)[0];
      if (locked) throw lockoutError(request, locked);
    }

    const found = request.repo.userByEmail(email);
    if (!found || !verifyPassword(password, found.passwordHash)) {
      if (lockoutConfig.enabled) {
        const emailVerdict = loginLockout.recordFailure(emailKey, lockoutConfig.emailLimit, nowMs);
        const ipVerdict = loginLockout.recordFailure(ipKey, lockoutConfig.ipLimit, nowMs);
        const locked = emailVerdict.locked ? emailVerdict : ipVerdict;
        if (locked.locked) throw lockoutError(request, locked);
      }
      throw invalidCredentials();
    }
    // A success clears the email bucket only: a known-good account must not be
    // able to reset an IP bucket an attacker is filling.
    if (lockoutConfig.enabled) loginLockout.clear(emailKey);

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

  /**
   * Administrative lockout unlock. An admin or owner of a workspace may clear
   * the failed-login email bucket and the approval step-up bucket of a member
   * of that same workspace. Buckets are global to the account, so the clear
   * applies everywhere; IP buckets are deliberately left untouched. The
   * action is recorded in the workspace event log.
   */
  router.post("/api/v1/workspaces/:workspaceId/lockouts/unlock", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");

    const email = normalizeEmail(requireString(request.body, "email", { maxLength: 254 }));
    const target = request.repo.userByEmail(email);
    if (!target) throw notFound("No account with that email");
    if (!request.repo.memberRole(workspaceId, target.id)) {
      throw forbidden("Target user is not a member of this workspace");
    }

    const loginCleared = loginLockout.clearDurable(emailLockoutKey(email));
    if (!loginCleared) {
      throw new ApiError(
        503,
        "lockout_unlock_failed",
        "Could not clear the stored login lockout; the lockout remains in effect",
      );
    }
    const approvalStepUpCleared = approvalStepUpLockout.clearDurable(target.id);
    if (!approvalStepUpCleared) {
      throw new ApiError(
        503,
        "lockout_unlock_failed",
        "Could not clear the stored approval step-up lockout; the lockout remains in effect",
      );
    }

    const now = request.now();
    const event = {
      id: newId("evt"),
      workspaceId,
      type: "auth.lockout.unlocked",
      payload: {
        workspaceId,
        actorUserId: identity.userId,
        actorKind: identity.kind,
        targetUserId: target.id,
        targetEmail: target.email,
        buckets: ["loginEmail", "approvalStepUp"],
      },
      createdAt: now.toISOString(),
    };
    request.repo.appendEvent({
      id: event.id,
      workspaceId: event.workspaceId,
      type: event.type,
      payloadJson: JSON.stringify(event.payload),
      createdAt: event.createdAt,
    });
    request.events.publish(event);

    return {
      body: {
        unlocked: {
          userId: target.id,
          email: target.email,
          workspaceId,
          buckets: { loginEmail: true, approvalStepUp: true },
          unlockedAt: now.toISOString(),
        },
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
        stepUp:
          identity.kind === "session" && identity.sessionId
            ? stepUpStatus(request.repo, identity.sessionId, request.config, request.now())
            : { active: false, verifiedAt: null, expiresAt: null, method: null },
      },
    };
  });

  /**
   * Re-authenticate the current browser session. The timestamp is persisted on
   * `sessions`, so high-risk approvals can require it to be recent. API tokens
   * cannot step up: a token is not a human re-authentication.
   */
  router.post("/api/v1/auth/step-up", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    if (identity.kind !== "session" || !identity.sessionId) {
      throw forbidden("Step-up requires a browser session, not an API token");
    }
    // Two methods prove the same thing here: the account password (a real
    // re-authentication) or a fresh TOTP code from an enrolled authenticator.
    // Exactly one is accepted; supplying both is ambiguous and refused.
    const body = isRecord(request.body) ? request.body : {};
    const password = typeof body.password === "string" && body.password.length > 0 ? body.password : null;
    const totpMethod = body.method === "totp";
    const totpRaw =
      typeof body.totpCode === "string"
        ? body.totpCode
        : totpMethod && typeof body.code === "string"
          ? body.code
          : null;
    const totpCode = totpRaw && totpRaw.trim().length > 0 ? totpRaw.trim() : null;
    if ((password === null) === (totpCode === null)) {
      throw badRequest('Provide exactly one of "password" or "totpCode"');
    }
    const user = request.repo.userById(identity.userId);
    if (!user) throw unauthorized();

    const now = request.now();
    const nowMs = now.getTime();
    const emailKey = emailLockoutKey(user.email);
    const ipKey = ipLockoutKey(clientIp(request));
    if (lockoutConfig.enabled) {
      const verdicts = [loginLockout.check(emailKey, nowMs), loginLockout.check(ipKey, nowMs)];
      const locked = verdicts
        .filter((verdict) => verdict.locked)
        .sort((left, right) => right.retryAfterSeconds - left.retryAfterSeconds)[0];
      if (locked) throw lockoutError(request, locked);
    }

    /** Failures of either method count toward the same lockout buckets. */
    const failAttempt = (error: ApiError): ApiError => {
      if (!lockoutConfig.enabled) return error;
      const emailVerdict = loginLockout.recordFailure(emailKey, lockoutConfig.emailLimit, nowMs);
      const ipVerdict = loginLockout.recordFailure(ipKey, lockoutConfig.ipLimit, nowMs);
      const locked = emailVerdict.locked ? emailVerdict : ipVerdict;
      return locked.locked ? lockoutError(request, locked) : error;
    };

    let method: "password" | "totp";
    if (password !== null) {
      if (!verifyPassword(password, user.passwordHash)) throw failAttempt(invalidCredentials());
      method = "password";
    } else {
      const row = userMfa(request.repo, user.id);
      if (!row || !row.enabled) {
        // No secret to check against is a configuration refusal, not a bad
        // code: say so plainly instead of blaming the user's code.
        throw new ApiError(
          400,
          "totp_not_enrolled",
          "TOTP is not enrolled for this account; use the password step-up instead",
        );
      }
      const secret = decryptMfaSecret(row, request.config);
      const step = verifyTotp(secret, totpCode as string, nowMs);
      // Same replay rule as login: a spent step is a replay even though the
      // HMAC still matches. The high-water mark is shared with login.
      const fresh = step !== null && (row.lastUsedStep === null || step > row.lastUsedStep);
      if (!fresh) {
        throw failAttempt(new ApiError(401, "invalid_totp", "Invalid authentication code"));
      }
      touchUserMfaStep(request.repo, user.id, step, now.toISOString());
      method = "totp";
    }
    if (lockoutConfig.enabled) loginLockout.clear(emailKey);
    request.repo.markSessionStepUp(identity.sessionId, now.toISOString(), method);
    const ttlSeconds = approvalStepUpConfig(request.config).ttlSeconds;
    return {
      body: {
        stepUp: {
          active: true,
          verifiedAt: now.toISOString(),
          expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
          method,
          ttlSeconds,
        },
      },
    };
  });

  // Enroll/activate/status/disable and the second login step live beside the
  // TOTP helpers they use; this module owns the password step that gates them.
  registerMfaRoutes(router, ctx);
  // Passkey enrolment, sign-in and step-up assertion, off unless
  // DIRGHA_WEBAUTHN_STEP_UP_ENABLED=1. Sign-in failures share the login lockout.
  registerWebAuthnRoutes(router, {
    loginLockout,
    lockoutConfig,
    loginOptionsLimiter: limiterFor(ctx, "auth.webauthn.login_options", 60, 60_000),
  });
}

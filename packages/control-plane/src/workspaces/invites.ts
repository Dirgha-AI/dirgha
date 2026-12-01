/**
 * Workspace invitations and seats.
 *
 * An invite is a single-use token bound to one email and one role. Only its
 * SHA-256 is stored, the plaintext is returned once, and acceptance either
 * attaches the existing account for that email or creates exactly one new one —
 * never a duplicate because someone was invited before they signed up.
 */

import type { AppContext, RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, forbidden, notFound, tooManyRequests } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { SlidingWindowLimiter } from "../http/rate-limit.ts";
import type { Router } from "../http/router.ts";
import { newId, randomBase62, sha256Hex } from "../lib/crypto.ts";
import { ROLE_RANK, type Role, type WorkspaceInviteRow } from "../types.ts";
import { assertPasswordPolicy, hashPassword } from "../auth/passwords.ts";
import { csrfCookie, issueSession, sessionCookie, userAgentOf } from "../auth/sessions.ts";
import { parseRole } from "./roles.ts";
import { seatSummary } from "./seats.ts";

const INVITE_NAMESPACE = "dri_";
const INVITE_SECRET_LENGTH = 32;
const INVITE_PREFIX_LENGTH = 12;
const INVITE_MIN_TTL_SECONDS = 3600;
const INVITE_MAX_TTL_SECONDS = 2_592_000;
const INVITE_DEFAULT_TTL_SECONDS = 604_800;
const ACCEPT_ATTEMPT_LIMIT = 20;
const ACCEPT_ATTEMPT_WINDOW_MS = 60_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw badRequest("Enter a valid email address");
  }
  return email;
}

function inviteView(row: WorkspaceInviteRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role,
    tokenPrefix: row.tokenPrefix,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    acceptedAt: row.acceptedAt,
    revokedAt: row.revokedAt,
  };
}

function originOf(ctx: RequestContext): string {
  const forwarded = String(ctx.req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const scheme = forwarded && forwarded.length > 0 ? forwarded : ctx.config.secureCookies ? "https" : "http";
  return `${scheme}://${String(ctx.req.headers.host ?? "127.0.0.1")}`;
}

function inviteUnavailable(): ApiError {
  return new ApiError(404, "invite_unavailable", "This invitation is not available");
}

export function registerInviteRoutes(router: Router, ctx: AppContext): void {
  const acceptLimiter = new SlidingWindowLimiter(ACCEPT_ATTEMPT_LIMIT, ACCEPT_ATTEMPT_WINDOW_MS);

  router.post("/api/v1/workspaces/:workspaceId/invites", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    const callerRole = requireWorkspaceRole(request, identity, workspaceId, "admin");
    const body = isRecord(request.body) ? request.body : {};

    const email = normalizeEmail(requireString(body, "email", { maxLength: 254 }));
    const role = parseRole(optionalString(body, "role"), "viewer");
    if (ROLE_RANK[role] > ROLE_RANK[callerRole]) {
      throw forbidden(`Cannot invite with role ${role} above your own role ${callerRole}`);
    }

    const identityOfEmail = request.repo.userByEmail(email);
    if (identityOfEmail && request.repo.memberRole(workspaceId, identityOfEmail.id)) {
      throw conflict("That email is already a member of this workspace");
    }

    const now = request.now();
    const nowIso = now.toISOString();
    if (request.repo.pendingInviteForEmail(workspaceId, email, nowIso)) {
      throw conflict("That email already has a pending invitation");
    }

    // Seats are counted from real rows every time, never cached.
    const seats = seatSummary(request.repo, workspaceId, nowIso, request.config.selfHostedSeatLimit);
    if (seats.available <= 0) {
      throw new ApiError(409, "seat_limit_reached", `This workspace has ${seats.used + seats.pending} of ${seats.limit} seats in use`, {
        limit: seats.limit,
        used: seats.used,
        pending: seats.pending,
      });
    }

    const requestedTtl = body.expiresInSeconds;
    let expiresAt: string;
    if (requestedTtl === undefined || requestedTtl === null) {
      expiresAt = new Date(now.getTime() + INVITE_DEFAULT_TTL_SECONDS * 1000).toISOString();
    } else if (
      !Number.isInteger(requestedTtl) ||
      (requestedTtl as number) < INVITE_MIN_TTL_SECONDS ||
      (requestedTtl as number) > INVITE_MAX_TTL_SECONDS
    ) {
      throw badRequest(
        `Field "expiresInSeconds" must be an integer between ${INVITE_MIN_TTL_SECONDS} and ${INVITE_MAX_TTL_SECONDS}`,
      );
    } else {
      expiresAt = new Date(now.getTime() + (requestedTtl as number) * 1000).toISOString();
    }

    const secret = `${INVITE_NAMESPACE}${randomBase62(INVITE_SECRET_LENGTH)}`;
    const invite = request.repo.createInvite({
      id: newId("inv"),
      workspaceId,
      email,
      role,
      tokenHash: sha256Hex(secret),
      tokenPrefix: secret.slice(0, INVITE_PREFIX_LENGTH),
      createdBy: identity.userId,
      createdAt: nowIso,
      expiresAt,
      acceptedAt: null,
      acceptedBy: null,
      revokedAt: null,
    });

    return {
      status: 201,
      body: { invite: inviteView(invite), token: secret, acceptUrl: `${originOf(request)}/api/v1/auth/accept-invite` },
    };
  });

  router.get("/api/v1/workspaces/:workspaceId/invites", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const nowIso = request.now().toISOString();
    return {
      body: {
        invites: request.repo.listPendingInvites(workspaceId, nowIso).map(inviteView),
        seats: seatSummary(request.repo, workspaceId, nowIso, request.config.selfHostedSeatLimit),
      },
    };
  });

  router.delete("/api/v1/workspaces/:workspaceId/invites/:inviteId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const revoked = request.repo.revokeInvite(workspaceId, request.params.inviteId as string, request.now().toISOString());
    if (!revoked) throw notFound("No pending invitation with that id in this workspace");
    return { status: 204 };
  });

  /**
   * Accept an invitation. Unauthenticated: the invite token is the credential,
   * which is why this endpoint is rate limited per client IP.
   */
  router.post("/api/v1/auth/accept-invite", async (request) => {
    const ip = request.req.socket.remoteAddress ?? "unknown";
    const now = request.now();
    if (!acceptLimiter.take(ip, now.getTime())) {
      throw tooManyRequests("Too many invitation attempts; try again in a minute");
    }

    const body = isRecord(request.body) ? request.body : {};
    const token = requireString(body, "token", { maxLength: 200 });
    const invite = request.repo.inviteByHash(sha256Hex(token));
    if (!invite || invite.revokedAt || invite.acceptedAt) throw inviteUnavailable();
    if (Date.parse(invite.expiresAt) <= now.getTime()) {
      throw new ApiError(410, "invite_expired", "This invitation has expired");
    }
    const workspace = request.repo.workspaceById(invite.workspaceId);
    if (!workspace) throw notFound("Workspace not found");

    const nowIso = now.toISOString();
    const suppliedName = optionalString(body, "name");
    if (suppliedName && suppliedName.length > 120) throw badRequest('Field "name" exceeds 120 characters');

    const outcome = request.repo.transaction(() => {
      let user = request.repo.userByEmail(invite.email);
      let created = false;
      if (!user) {
        const raw = body.password;
        if (typeof raw !== "string" || raw.length === 0) {
          throw new ApiError(
            400,
            "password_required",
            "A password is required to create the account this invitation is for",
          );
        }
        assertPasswordPolicy(raw);
        user = request.repo.createUser({
          id: newId("usr"),
          email: invite.email,
          name: suppliedName ?? invite.email.slice(0, invite.email.indexOf("@")),
          passwordHash: hashPassword(raw),
          createdAt: nowIso,
        });
        created = true;
      }
      const consumed = request.repo.acceptInvite(invite.id, nowIso, user.id);
      if (!consumed?.acceptedAt) throw inviteUnavailable();

      const existingRole = request.repo.memberRole(invite.workspaceId, user.id);
      const granted: Role =
        existingRole && ROLE_RANK[existingRole] > ROLE_RANK[invite.role] ? existingRole : invite.role;
      request.repo.addMember({ workspaceId: invite.workspaceId, userId: user.id, role: granted, createdAt: nowIso });
      return { user, created, granted };
    });

    request.repo.markUserLogin(outcome.user.id, nowIso);
    const issued = issueSession({
      repo: request.repo,
      config: request.config,
      userId: outcome.user.id,
      userAgent: userAgentOf(request.req.headers["user-agent"]),
      now,
    });
    request.res.setHeader("set-cookie", [
      sessionCookie(request.config, issued.token),
      csrfCookie(request.config, issued.csrfToken),
    ]);

    return {
      body: {
        user: {
          id: outcome.user.id,
          email: outcome.user.email,
          name: outcome.user.name,
          createdAt: outcome.user.createdAt,
          lastLoginAt: nowIso,
        },
        workspace: { id: invite.workspaceId, role: outcome.granted, created: outcome.created },
        csrfToken: issued.csrfToken,
        expiresAt: issued.session.expiresAt,
      },
    };
  });
}

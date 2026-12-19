/**
 * Identity + authorisation middleware.
 *
 * Two credentials are accepted: the `dirgha_session` HttpOnly cookie (a random
 * opaque token whose SHA-256 is stored) and `Authorization: Bearer drg_...`
 * API tokens (also stored as SHA-256). Nothing here trusts a client-supplied
 * role; roles come from `workspace_members` / `api_tokens`.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestContext } from "./context.ts";
import { CSRF_COOKIE, SESSION_COOKIE, parseCookies } from "./cookies.ts";
import { forbidden, unauthorized } from "./errors.ts";
import { ROLE_RANK, type Identity, type Role } from "../types.ts";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function bearerToken(ctx: RequestContext): string | undefined {
  const header = ctx.req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string).trim() : undefined;
}

/**
 * Resolve the caller from a Bearer token or the session cookie. Returns
 * undefined when no credential is present or it is invalid/expired.
 */
export function resolveIdentity(ctx: RequestContext): Identity | undefined {
  if (ctx.identity) return ctx.identity;
  const nowIso = ctx.now().toISOString();

  const bearer = bearerToken(ctx);
  if (bearer) {
    const token = ctx.repo.apiTokenByHash(sha256Hex(bearer));
    if (!token || token.revokedAt) return undefined;
    const user = ctx.repo.userById(token.createdBy);
    if (!user) return undefined;
    const memberRole = ctx.repo.memberRole(token.workspaceId, user.id);
    if (!memberRole || ROLE_RANK[memberRole] < ROLE_RANK[token.role]) {
      // Membership is authoritative even for credentials minted before this
      // check existed. Retire the stale token while refusing the request.
      ctx.repo.revokeApiToken(token.workspaceId, token.id, nowIso);
      return undefined;
    }
    ctx.repo.touchApiToken(token.id, nowIso);
    ctx.identity = {
      kind: "token",
      userId: user.id,
      email: user.email,
      name: user.name,
      tokenId: token.id,
      workspaceId: token.workspaceId,
      role: token.role,
    };
    return ctx.identity;
  }

  const cookies = Object.keys(ctx.cookies).length > 0 ? ctx.cookies : parseCookies(ctx.req.headers.cookie);
  const sessionToken = cookies[SESSION_COOKIE];
  if (!sessionToken) return undefined;
  const session = ctx.repo.sessionByTokenHash(sha256Hex(sessionToken));
  if (!session || session.revokedAt) return undefined;
  if (Date.parse(session.expiresAt) <= ctx.now().getTime()) return undefined;
  const user = ctx.repo.userById(session.userId);
  if (!user) return undefined;
  ctx.identity = {
    kind: "session",
    userId: user.id,
    email: user.email,
    name: user.name,
    sessionId: session.id,
  };
  return ctx.identity;
}

export function requireIdentity(ctx: RequestContext): Identity {
  const identity = resolveIdentity(ctx);
  if (!identity) throw unauthorized();
  return identity;
}

export function requireRole(identity: Identity, role: Role): void {
  if (!identity.role) throw forbidden("This credential carries no workspace role");
  if (ROLE_RANK[identity.role] < ROLE_RANK[role]) {
    throw forbidden(`Requires role ${role} or higher`);
  }
}

/**
 * Workspace authorisation: the caller must be a member of the workspace (or
 * hold an API token bound to it) with at least `role`. Returns the role.
 */
export function requireWorkspaceRole(
  ctx: RequestContext,
  identity: Identity,
  workspaceId: string,
  role: Role,
): Role {
  if (identity.kind === "token") {
    if (identity.workspaceId !== workspaceId) throw forbidden("API token is bound to another workspace");
    requireRole(identity, role);
    return identity.role as Role;
  }
  const memberRole = ctx.repo.memberRole(workspaceId, identity.userId);
  if (!memberRole) throw forbidden("Not a member of this workspace");
  if (ROLE_RANK[memberRole] < ROLE_RANK[role]) throw forbidden(`Requires role ${role} or higher`);
  return memberRole;
}

function originOfValue(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function requestOrigin(ctx: RequestContext): string {
  const forwarded = String(ctx.req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim();
  const scheme = forwarded && forwarded.length > 0 ? forwarded : ctx.config.secureCookies ? "https" : "http";
  return `${scheme}://${String(ctx.req.headers.host ?? "127.0.0.1")}`;
}

/**
 * Same-origin check for browser mutations. Only an explicit `Origin` header is
 * checked (native clients and curl omit it); when present it must match this
 * request's origin or a configured first-party web origin. `Origin: null` is
 * refused because sandboxed frames and file URLs send it.
 */
export function requireSameOrigin(ctx: RequestContext): void {
  const header = ctx.req.headers.origin;
  if (header === undefined) return;
  const origin = typeof header === "string" ? header.trim() : "";
  if (!origin || origin === "null") throw forbidden("Origin not allowed");
  const allowed = new Set<string>();
  const own = requestOrigin(ctx);
  allowed.add(own);
  for (const candidate of [ctx.config.corsOrigin, ctx.config.leads?.webBaseUrl, ctx.config.billing?.publicUrl]) {
    const normalized = originOfValue(candidate);
    if (normalized) allowed.add(normalized);
  }
  if (!allowed.has(origin)) throw forbidden("Origin not allowed");
}

/**
 * CSRF double-submit for cookie-authenticated mutations: the `x-dirgha-csrf`
 * header must hash to the value stored on the session, the readable
 * `dirgha_csrf` cookie must carry the same token, and any explicit `Origin`
 * header must be same-origin. Bearer-token callers are exempt (no ambient
 * credential).
 */
export function requireCsrf(ctx: RequestContext, identity: Identity): void {
  if (identity.kind !== "session" || !identity.sessionId) return;
  requireSameOrigin(ctx);
  const session = ctx.repo.sessionById(identity.sessionId);
  if (!session) throw unauthorized();
  const header = ctx.req.headers["x-dirgha-csrf"];
  const headerToken = typeof header === "string" ? header.trim() : "";
  const cookieToken = (ctx.cookies[CSRF_COOKIE] ?? "").trim();
  if (!headerToken || !cookieToken || headerToken !== cookieToken) {
    throw forbidden("CSRF token missing or mismatched");
  }
  if (!safeEqualHex(sha256Hex(headerToken), session.csrfHash)) {
    throw forbidden("CSRF token does not match this session");
  }
}

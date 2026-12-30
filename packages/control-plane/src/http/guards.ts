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
import { consumeWorkspaceRequest } from "../workspaces/quotas.ts";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Paths that stay reachable when a workspace is over its request allowance.
 * A customer who is being refused must be able to read why, and an operator
 * probe must not spend the allowance it is measuring. Everything else counts.
 */
const QUOTA_EXEMPT_PREFIXES = [
  "/api/v1/billing/status",
  "/api/v1/chat/quota",
  "/api/v1/health",
  "/api/health",
];

/** Request contexts already counted, so a re-attribution cannot spend twice. */
const quotaAccounted = new WeakSet<RequestContext>();

function quotaExempt(ctx: RequestContext): boolean {
  return QUOTA_EXEMPT_PREFIXES.some((prefix) => ctx.pathname === prefix || ctx.pathname.startsWith(`${prefix}/`));
}

/**
 * Tag the current request with a workspace whose authority was just proven.
 * Call this only after authentication/authorization succeeded and only with
 * an internal workspace id derived from the credential or a verified record —
 * never with raw client input (path/query/body). `app.ts` forwards it to the
 * metrics registry for per-workspace request counts and latency.
 *
 * This is also where the per-plan request allowance is spent. It runs after
 * the workspace is proven and before the route handler's own work, so a
 * workspace over its daily limit is refused with `429 plan_quota_exceeded`
 * before the handler reads or writes anything. Only the first attribution in a
 * request counts: a token request is tagged once by `resolveIdentity` and again
 * by `requireWorkspaceRole`, and the second call must not spend twice.
 */
export function attributeRequestWorkspace(ctx: RequestContext, workspaceId: string): void {
  const trimmed = workspaceId.trim();
  if (trimmed.length === 0) return;
  ctx.metricsWorkspaceId = trimmed;
  if (!quotaAccounted.has(ctx) && !quotaExempt(ctx)) {
    quotaAccounted.add(ctx);
    consumeWorkspaceRequest(ctx.repo, trimmed, ctx.now().toISOString());
  }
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
    // An API token is bound to one workspace, so its validated identity
    // attributes the request even on identity-only routes.
    attributeRequestWorkspace(ctx, token.workspaceId);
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
    attributeRequestWorkspace(ctx, workspaceId);
    return identity.role as Role;
  }
  const memberRole = ctx.repo.memberRole(workspaceId, identity.userId);
  if (!memberRole) throw forbidden("Not a member of this workspace");
  if (ROLE_RANK[memberRole] < ROLE_RANK[role]) throw forbidden(`Requires role ${role} or higher`);
  // Attribute to the workspace actually authorised for this request (never
  // the user's first membership), and only after the check passes.
  attributeRequestWorkspace(ctx, workspaceId);
  return memberRole;
}

/**
 * CSRF double-submit for cookie-authenticated mutations: the `x-dirgha-csrf`
 * header must hash to the value stored on the session, and the readable
 * `dirgha_csrf` cookie must carry the same token. Bearer-token callers are
 * exempt (no ambient credential).
 */
export function requireCsrf(ctx: RequestContext, identity: Identity): void {
  if (identity.kind !== "session" || !identity.sessionId) return;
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

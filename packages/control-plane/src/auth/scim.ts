/**
 * SCIM 2.0 (RFC 7643 / 7644) provisioning primitives.
 *
 * The surface is deliberately narrow and tenant-bounded: one deployment
 * configures exactly one workspace (`DIRGHA_SCIM_WORKSPACE_ID`) and one bearer
 * token (`DIRGHA_SCIM_BEARER_TOKEN`). With either missing the module fails
 * closed with 503; a wrong or absent bearer is 401, compared in constant time.
 *
 * Roles are the invariant that matters. `oidc-roles.ts` establishes that no
 * group claim may produce `owner`; this module holds the same line for
 * provisioning — an attempt to assign or escalate to `owner` is refused with
 * 403 and nothing is written. The only assignable roles are viewer, approver
 * and admin, so `admin` is the ceiling.
 *
 * Groups are modelled over the existing membership table rather than a new one:
 * a SCIM group is a role group (`role-admin`, `role-viewer`, ...), and adding or
 * removing a member changes that member's role or membership. That keeps the
 * provisioned state in one place instead of inventing a second source of truth.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestContext } from "../http/context.ts";
import { isRecord, optionalString, requireString } from "../http/context.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import type { RouteResult } from "../http/router.ts";
import { newId } from "../lib/crypto.ts";
import { NO_PASSWORD_HASH } from "./passwords.ts";
import { ROLE_RANK, type MembershipRow, type Role, type UserRow, type WorkspaceRow } from "../types.ts";
import { ROLES } from "../workspaces/roles.ts";
import { assertWithinQuota } from "../workspaces/quotas.ts";

export const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const SCIM_PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const SCIM_SERVICE_PROVIDER_SCHEMA =
  "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";

/** A token shorter than this is treated as no configuration, never as a secret. */
const SCIM_TOKEN_MIN_LENGTH = 16;
const SCIM_DEFAULT_PAGE_SIZE = 100;
const SCIM_MAX_PAGE_SIZE = 1_000;
const SCIM_CONTENT_TYPE = "application/scim+json; charset=utf-8";
const ASSIGNABLE_ROLES: readonly Role[] = ["viewer", "approver", "admin"];
const USER_NAME_MAX_LENGTH = 254;

export interface ScimConfig {
  workspaceId: string;
  bearerToken: string;
}

export interface ScimAuth {
  config: ScimConfig;
  workspace: WorkspaceRow;
}

/** Read and validate the deployment configuration; `null` means fail closed. */
export function scimConfig(env: NodeJS.ProcessEnv = process.env): ScimConfig | null {
  const workspaceId = env.DIRGHA_SCIM_WORKSPACE_ID?.trim() ?? "";
  const bearerToken = env.DIRGHA_SCIM_BEARER_TOKEN?.trim() ?? "";
  if (workspaceId.length === 0 || bearerToken.length < SCIM_TOKEN_MIN_LENGTH) return null;
  return { workspaceId, bearerToken };
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time compare: both sides are hashed, so lengths always match. */
export function scimTokenMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function bearerFrom(ctx: RequestContext): string | undefined {
  const header = ctx.req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string).trim() : undefined;
}

/**
 * 503 when unconfigured or pointing at a workspace that does not exist, 401 when
 * the bearer is missing or wrong. Nothing about the tenant is revealed to an
 * unauthenticated caller.
 */
export function requireScim(ctx: RequestContext): ScimAuth {
  const config = scimConfig();
  if (!config) {
    throw new ApiError(
      503,
      "scim_not_configured",
      "SCIM provisioning is not configured for this deployment",
    );
  }
  const provided = bearerFrom(ctx);
  if (!provided || !scimTokenMatches(provided, config.bearerToken)) {
    throw new ApiError(401, "unauthenticated", "SCIM bearer token required");
  }
  const workspace =
    ctx.repo.workspaceById(config.workspaceId) ?? ctx.repo.workspaceBySlug(config.workspaceId);
  if (!workspace) {
    throw new ApiError(
      503,
      "scim_not_configured",
      "Configured SCIM workspace does not exist",
    );
  }
  return { config, workspace };
}

/** Every SCIM response is `application/scim+json`, including list responses. */
export function scimResponse(body: unknown, status = 200): RouteResult {
  return { status, body, headers: { "content-type": SCIM_CONTENT_TYPE } };
}

function scimError(status: number, code: string, detail: string, scimType: string): ApiError {
  return new ApiError(status, code, detail, { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], scimType, status });
}

// ── roles ──────────────────────────────────────────────────────────────────

function roleTokens(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string") return item.trim() ? [item.trim()] : [];
      if (isRecord(item) && typeof item.value === "string" && item.value.trim()) return [item.value.trim()];
      throw badRequest(`${label} entries must be strings or objects with a string "value"`);
    });
  }
  if (isRecord(value) && typeof value.value === "string" && value.value.trim()) return [value.value.trim()];
  throw badRequest(`${label} must be a role name or an array of roles`);
}

/**
 * Map a SCIM role claim to a workspace role. `owner` is refused (403) rather
 * than clamped, so a misconfigured IdP is visible instead of silently weakened.
 * Unknown values are a 400; no claim at all falls back to the caller's default.
 */
export function roleFromScim(value: unknown, fallback: Role = "viewer"): Role {
  const tokens = roleTokens(value, "roles").map((token) => token.toLowerCase());
  if (tokens.length === 0) return fallback;
  for (const token of tokens) {
    if (token === "owner" || token === "owners") {
      throw new ApiError(
        403,
        "scim_owner_forbidden",
        "SCIM provisioning may never assign or escalate to owner",
      );
    }
    if (!(ASSIGNABLE_ROLES as readonly string[]).includes(token)) {
      throw badRequest(`SCIM roles must be one of ${ASSIGNABLE_ROLES.join(", ")}`);
    }
  }
  return tokens.sort((a, b) => ROLE_RANK[b as Role] - ROLE_RANK[a as Role])[0] as Role;
}

function normalizedGroupRole(displayName: string): Role {
  const lower = displayName.trim().toLowerCase();
  const singular = lower.endsWith("s") && !lower.endsWith("ss") ? lower.slice(0, -1) : lower;
  if (singular === "owner") {
    throw new ApiError(403, "scim_owner_forbidden", "SCIM groups may never grant owner");
  }
  return roleFromScim(singular, "viewer");
}

export function roleGroupId(role: Role): string {
  return `role-${role}`;
}

export function roleFromGroupId(id: string): Role | undefined {
  return (ROLES as string[]).includes(id.replace(/^role-/, ""))
    ? (id.replace(/^role-/, "") as Role)
    : undefined;
}

// ── users and groups as SCIM resources ─────────────────────────────────────

interface ScimName {
  givenName?: string;
  familyName?: string;
  formatted: string;
}

function splitDisplayName(name: string): ScimName {
  const trimmed = name.trim();
  const space = trimmed.lastIndexOf(" ");
  if (space <= 0) return { givenName: trimmed, formatted: trimmed };
  return {
    givenName: trimmed.slice(0, space),
    familyName: trimmed.slice(space + 1),
    formatted: trimmed,
  };
}

export interface ScimUserInput {
  userName: string;
  displayName: string;
}

/** Resolve the human name from the usual SCIM fields, then the email local part. */
export function scimUserInput(body: unknown): ScimUserInput {
  const record = isRecord(body) ? body : {};
  const userName = requireString(record, "userName", { maxLength: USER_NAME_MAX_LENGTH })
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(userName)) {
    throw scimError(400, "invalid_request", 'Field "userName" must be an email address', "invalidValue");
  }
  const displayName = optionalString(record, "displayName");
  const name = isRecord(record.name) ? record.name : {};
  const formatted = optionalString(name, "formatted");
  const given = optionalString(name, "givenName") ?? "";
  const family = optionalString(name, "familyName") ?? "";
  const joined = [given, family].filter((part) => part.length > 0).join(" ");
  const fallback = userName.split("@")[0] ?? userName;
  return {
    userName,
    displayName: displayName ?? formatted ?? (joined || fallback),
  };
}

export function scimUserResource(
  user: UserRow,
  role: Role | null,
  memberSince: string,
): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.id,
    externalId: user.id,
    userName: user.email,
    name: splitDisplayName(user.name),
    displayName: user.name,
    active: role !== null,
    roles: role === null ? [] : [{ value: role, primary: true }],
    meta: {
      resourceType: "User",
      created: memberSince,
      lastModified: memberSince,
      location: `/scim/v2/Users/${user.id}`,
    },
  };
}

function groupMembers(ctx: RequestContext, workspaceId: string, role: Role): Array<Record<string, unknown>> {
  return ctx.repo
    .listMembers(workspaceId)
    .filter((member) => member.role === role)
    .map((member) => {
      const user = ctx.repo.userById(member.userId);
      return {
        value: member.userId,
        display: user?.email ?? member.userId,
        $ref: user ? `/scim/v2/Users/${user.id}` : undefined,
      };
    });
}

export function scimGroupResource(
  ctx: RequestContext,
  workspaceId: string,
  role: Role,
): Record<string, unknown> {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: roleGroupId(role),
    displayName: role === "owner" ? "Owners" : `${role.charAt(0).toUpperCase()}${role.slice(1)}s`,
    members: groupMembers(ctx, workspaceId, role),
    meta: {
      resourceType: "Group",
      location: `/scim/v2/Groups/${roleGroupId(role)}`,
    },
  };
}

// ── filters and pagination ─────────────────────────────────────────────────

export interface ScimFilter {
  attribute: "userName" | "id";
  value: string;
}

const FILTER_PATTERN = /^\s*(userName|id)\s+eq\s+"([^"]*)"\s*$/i;

/** Only the two equality filters this surface can answer; anything else is 400. */
export function parseScimFilter(raw: string | undefined): ScimFilter | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const match = FILTER_PATTERN.exec(raw);
  if (!match) {
    throw scimError(
      400,
      "invalid_filter",
      'Only `userName eq "..."` and `id eq "..."` filters are supported',
      "invalidFilter",
    );
  }
  const attribute = (match[1] as string).toLowerCase() === "username" ? "userName" : "id";
  return { attribute, value: match[2] as string };
}

export interface ScimPage {
  startIndex: number;
  count: number;
}

export function scimPage(query: Record<string, string>): ScimPage {
  const startRaw = Number(query.startIndex ?? 1);
  const countRaw = Number(query.count ?? SCIM_DEFAULT_PAGE_SIZE);
  const startIndex =
    Number.isFinite(startRaw) && startRaw >= 1 ? Math.trunc(startRaw) : 1;
  const count =
    Number.isFinite(countRaw) && countRaw >= 0
      ? Math.min(Math.trunc(countRaw), SCIM_MAX_PAGE_SIZE)
      : SCIM_DEFAULT_PAGE_SIZE;
  return { startIndex, count };
}

export function scimListResponse(
  resources: unknown[],
  totalResults: number,
  page: ScimPage,
): Record<string, unknown> {
  return {
    schemas: [SCIM_LIST_SCHEMA],
    totalResults,
    itemsPerPage: resources.length,
    startIndex: page.startIndex,
    Resources: resources,
  };
}

// ── patch parsing ──────────────────────────────────────────────────────────

export interface ScimPatchOperation {
  op: "add" | "replace" | "remove";
  path: string;
  value: unknown;
}

export function parseScimPatch(body: unknown): ScimPatchOperation[] {
  const record = isRecord(body) ? body : {};
  const raw = record.Operations ?? record.operations;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw badRequest('Field "Operations" must be a non-empty array');
  }
  return raw.map((entry) => {
    if (!isRecord(entry)) throw badRequest("Each PATCH operation must be an object");
    const op = typeof entry.op === "string" ? entry.op.trim().toLowerCase() : "";
    if (op !== "add" && op !== "replace" && op !== "remove") {
      throw scimError(400, "invalid_request", 'PATCH "op" must be add, replace or remove', "invalidSyntax");
    }
    const path = typeof entry.path === "string" ? entry.path.trim() : "";
    return { op, path, value: entry.value };
  });
}

export function scimBooleanValue(value: unknown, label: string): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  if (isRecord(value) && typeof value.value === "boolean") return value.value;
  throw badRequest(`${label} must be true or false`);
}

// ── mutations ──────────────────────────────────────────────────────────────

/** Create the account if the IdP names a user we have never seen. */
export function ensureScimUser(
  ctx: RequestContext,
  input: ScimUserInput,
  nowIso: string,
): { user: UserRow; created: boolean } {
  const existing = ctx.repo.userByEmail(input.userName);
  if (existing) return { user: existing, created: false };
  const user = ctx.repo.createUser({
    id: newId("usr"),
    email: input.userName,
    name: input.displayName,
    // Provisioned by the IdP: there is no local password to guess or set.
    passwordHash: NO_PASSWORD_HASH,
    createdAt: nowIso,
  });
  return { user, created: true };
}

/**
 * Add or re-role a member inside the SCIM workspace. Refuses owner targets and
 * owner assignments; a new membership respects the workspace seat quota.
 */
export function provisionMember(
  ctx: RequestContext,
  workspaceId: string,
  userId: string,
  role: Role,
  nowIso: string,
): MembershipRow {
  if (role === "owner") {
    throw new ApiError(403, "scim_owner_forbidden", "SCIM provisioning may never assign owner");
  }
  const current = ctx.repo.memberRole(workspaceId, userId);
  if (current === "owner") {
    throw forbidden("SCIM may not change the workspace owner's role");
  }
  if (current === undefined) {
    assertWithinQuota(ctx.repo, workspaceId, "members", nowIso);
  }
  const membership = ctx.repo.addMember({ workspaceId, userId, role, createdAt: nowIso });
  // A SCIM-managed role is not SSO's to rewrite on the next login.
  ctx.repo.deleteOidcRoleGrant(workspaceId, userId);
  return membership;
}

/**
 * Deprovision: drop the membership, the SSO grant, every live session and every
 * workspace API token created by the account, so an IdP deactivation takes
 * effect immediately. The owner is never removable through this surface.
 */
export function deprovisionMember(
  ctx: RequestContext,
  workspaceId: string,
  userId: string,
  nowIso: string,
): { sessionsRevoked: number; tokensRevoked: number } {
  const current = ctx.repo.memberRole(workspaceId, userId);
  if (current === undefined) throw notFound("User is not provisioned in this workspace");
  if (current === "owner") throw forbidden("SCIM may not deprovision the workspace owner");
  const tokensRevoked = ctx.repo.removeMember(workspaceId, userId, nowIso);
  ctx.repo.deleteOidcRoleGrant(workspaceId, userId);
  const sessionsRevoked = ctx.repo.revokeAllSessions(userId, nowIso);
  return { sessionsRevoked, tokensRevoked };
}

export function emitScimEvent(
  ctx: RequestContext,
  workspaceId: string,
  type: string,
  payload: unknown,
): void {
  const event = {
    id: newId("evt"),
    workspaceId,
    type,
    payload,
    createdAt: ctx.now().toISOString(),
  };
  ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(payload) });
  ctx.events.publish(event);
}

/** `id` values from a SCIM group member array. */
export function scimMemberIds(value: unknown): string[] {
  const raw = isRecord(value) && Array.isArray(value.members) ? value.members : value;
  if (!Array.isArray(raw)) throw badRequest('Field "members" must be an array');
  const ids = raw.map((entry) => {
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (isRecord(entry) && typeof entry.value === "string" && entry.value.trim()) return entry.value.trim();
    throw badRequest('Each group member must be a user id or an object with a string "value"');
  });
  return [...new Set(ids)];
}

export function groupRoleFromDisplayName(displayName: string): Role {
  return normalizedGroupRole(displayName);
}

export function scimConflict(message: string): ApiError {
  return conflict(message);
}

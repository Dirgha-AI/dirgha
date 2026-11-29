/**
 * API tokens (mint drg_live_ show-once, list, revoke).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import { randomBytes } from "node:crypto";
import type { AppContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { newId, sha256Hex } from "../lib/crypto.ts";
import { ROLE_RANK, type ApiTokenRow, type Role } from "../types.ts";
import { parseRole } from "../workspaces/roles.ts";

/** Public token shape: mirrors `ApiTokenDto` in the web contract, never the hash. */
interface ApiTokenView {
  id: string;
  workspaceId: string;
  name: string;
  tokenPrefix: string;
  role: Role;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

const TOKEN_NAMESPACE = "drg_live_";
const TOKEN_RANDOM_LENGTH = 24;
const TOKEN_PREFIX_LENGTH = 12;
const TOKEN_NAME_MAX_LENGTH = 80;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** 248 = 4 × 62; bytes at or above it are rejected to keep the draw uniform. */
const BASE62_REJECT_FROM = 248;

function randomBase62(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= BASE62_REJECT_FROM) continue;
      out += BASE62[byte % 62];
      if (out.length === length) break;
    }
  }
  return out;
}

/** The plaintext is returned exactly once, by the mint endpoint. */
function toTokenView(token: ApiTokenRow): ApiTokenView {
  return {
    id: token.id,
    workspaceId: token.workspaceId,
    name: token.name,
    tokenPrefix: token.tokenPrefix,
    role: token.role,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
    revokedAt: token.revokedAt,
  };
}

export function registerTokenRoutes(router: Router, ctx: AppContext): void {
  router.post("/api/v1/tokens", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId");
    const name = requireString(request.body, "name", { maxLength: TOKEN_NAME_MAX_LENGTH });
    const callerRole = requireWorkspaceRole(request, identity, workspaceId, "admin");

    const role = parseRole(optionalString(request.body, "role"), "approver");
    if (ROLE_RANK[role] > ROLE_RANK[callerRole]) {
      throw forbidden(`Cannot mint a token with role ${role} above your own role ${callerRole}`);
    }

    const secret = `${TOKEN_NAMESPACE}${randomBase62(TOKEN_RANDOM_LENGTH)}`;
    const token = request.repo.createApiToken({
      id: newId("tok"),
      workspaceId,
      name,
      tokenPrefix: secret.slice(0, TOKEN_PREFIX_LENGTH),
      tokenHash: sha256Hex(secret),
      role,
      createdBy: identity.userId,
      createdAt: request.now().toISOString(),
    });

    return { status: 201, body: { token: secret, tokenRecord: toTokenView(token) } };
  });

  router.get("/api/v1/workspaces/:workspaceId/tokens", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    return { body: { tokens: request.repo.listApiTokens(workspaceId).map(toTokenView) } };
  });

  router.delete("/api/v1/workspaces/:workspaceId/tokens/:tokenId", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    const tokenId = request.params.tokenId as string;
    requireWorkspaceRole(request, identity, workspaceId, "admin");
    const revoked = request.repo.revokeApiToken(workspaceId, tokenId, request.now().toISOString());
    if (!revoked) throw notFound("No active token with that id in this workspace");
    return { status: 204 };
  });
}

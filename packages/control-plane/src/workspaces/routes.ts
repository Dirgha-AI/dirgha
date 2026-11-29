/**
 * Workspaces (list, create, members, role checks).
 *
 * Slice-owned module: implement the endpoints here and register them on the
 * router. Everything shared (db, http, guards, events) comes from the scaffold.
 */

import { randomBytes } from "node:crypto";
import type { AppContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest, conflict, forbidden, notFound } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { newId } from "../lib/crypto.ts";
import { ROLE_RANK, type WorkspaceMembershipView, type WorkspaceRow } from "../types.ts";
import { parseRole } from "./roles.ts";

const NAME_MAX_LENGTH = 120;
const SLUG_BASE_MAX_LENGTH = 40;

function slugBase(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_BASE_MAX_LENGTH)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "workspace";
}

function uniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

export function registerWorkspaceRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/workspaces", async (request) => {
    const identity = requireIdentity(request);
    if (identity.kind === "token") {
      const workspace = identity.workspaceId ? request.repo.workspaceById(identity.workspaceId) : undefined;
      const workspaces: WorkspaceMembershipView[] =
        workspace && identity.role ? [{ ...workspace, role: identity.role }] : [];
      return { body: { workspaces } };
    }
    return { body: { workspaces: request.repo.listWorkspacesForUser(identity.userId) } };
  });

  router.post("/api/v1/workspaces", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const name = requireString(request.body, "name", { maxLength: NAME_MAX_LENGTH });
    const base = slugBase(name);
    const nowIso = request.now().toISOString();

    let workspace: WorkspaceRow | undefined;
    for (let attempt = 0; attempt < 2 && !workspace; attempt += 1) {
      const slug = `${base}-${randomBytes(3).toString("hex")}`;
      if (request.repo.workspaceBySlug(slug)) continue;
      try {
        workspace = request.repo.createWorkspace({
          id: newId("ws"),
          name,
          slug,
          createdBy: identity.userId,
          createdAt: nowIso,
        });
      } catch (error) {
        if (!uniqueViolation(error)) throw error;
      }
    }
    if (!workspace) throw conflict("Could not allocate a unique workspace slug; please retry");

    return { status: 201, body: { workspace: { ...workspace, role: "owner" } } };
  });

  router.get("/api/v1/workspaces/:workspaceId/members", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.params.workspaceId as string;
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    const members = request.repo.listMembers(workspaceId).map((member) => ({
      userId: member.userId,
      email: request.repo.userById(member.userId)?.email ?? "",
      role: member.role,
      createdAt: member.createdAt,
    }));
    return { body: { members } };
  });

  router.post("/api/v1/workspaces/:workspaceId/members", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = request.params.workspaceId as string;
    const callerRole = requireWorkspaceRole(request, identity, workspaceId, "admin");

    const email = requireString(request.body, "email", { maxLength: 254 }).trim().toLowerCase();
    const role = parseRole(optionalString(request.body, "role"), "viewer");
    if (ROLE_RANK[role] > ROLE_RANK[callerRole]) {
      throw forbidden(`Cannot grant role ${role} above your own role ${callerRole}`);
    }

    const target = request.repo.userByEmail(email);
    if (!target) throw notFound("No account with that email");
    const existing = request.repo.memberRole(workspaceId, target.id);
    if (existing && ROLE_RANK[existing] > ROLE_RANK[callerRole]) {
      throw forbidden("Cannot change a member whose role is above your own");
    }

    const createdAt = request.now().toISOString();
    const membership = request.repo.addMember({ workspaceId, userId: target.id, role, createdAt });
    return {
      status: 201,
      body: { member: { userId: target.id, email: target.email, role: membership.role, createdAt } },
    };
  });
}

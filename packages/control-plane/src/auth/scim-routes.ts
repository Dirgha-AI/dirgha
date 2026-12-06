/**
 * SCIM 2.0 routes (RFC 7644), scoped to the single workspace named by
 * `DIRGHA_SCIM_WORKSPACE_ID` and authenticated by the bearer token in
 * `DIRGHA_SCIM_BEARER_TOKEN`.
 *
 * Supported resources:
 * - `GET /scim/v2/ServiceProviderConfig`
 * - `GET|POST /scim/v2/Users`, `GET|PATCH /scim/v2/Users/:id`
 * - `GET|POST /scim/v2/Groups`, `GET|PATCH /scim/v2/Groups/:id`
 *
 * No route here can read or write another tenant: the workspace comes from
 * configuration, never from the request. An account that is not a member of the
 * configured workspace is a 404, and every role assignment is capped at `admin`.
 */

import type { AppContext } from "../http/context.ts";
import { isRecord, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest, forbidden, notFound } from "../http/errors.ts";
import type { Role } from "../types.ts";
import { ROLES } from "../workspaces/roles.ts";
import { assertWithinQuota } from "../workspaces/quotas.ts";
import {
  SCIM_SERVICE_PROVIDER_SCHEMA,
  deprovisionMember,
  emitScimEvent,
  ensureScimUser,
  groupRoleFromDisplayName,
  parseScimFilter,
  parseScimPatch,
  provisionMember,
  requireScim,
  roleFromGroupId,
  roleFromScim,
  scimBooleanValue,
  scimConflict,
  scimGroupResource,
  scimListResponse,
  scimMemberIds,
  scimPage,
  scimResponse,
  scimUserInput,
  scimUserResource,
} from "./scim.ts";

function serviceProviderConfig(workspaceSlug: string): Record<string, unknown> {
  return {
    schemas: [SCIM_SERVICE_PROVIDER_SCHEMA],
    documentationUri: "/docs/privacy/DATA-RESIDENCY.md",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 1_000 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description: `Provisioning token scoped to workspace "${workspaceSlug}"`,
        primary: true,
      },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: "/scim/v2/ServiceProviderConfig" },
  };
}

export function registerScimRoutes(router: Router, _ctx: AppContext): void {
  router.get("/scim/v2/ServiceProviderConfig", async (request) => {
    const { workspace } = requireScim(request);
    return scimResponse(serviceProviderConfig(workspace.slug));
  });

  router.get("/scim/v2/Users", async (request) => {
    const { workspace } = requireScim(request);
    const filter = parseScimFilter(request.query.filter);
    const page = scimPage(request.query);

    let members = request.repo.listMembers(workspace.id);
    if (filter?.attribute === "id") {
      members = members.filter((member) => member.userId === filter.value);
    } else if (filter?.attribute === "userName") {
      const wanted = filter.value.trim().toLowerCase();
      members = members.filter(
        (member) => request.repo.userById(member.userId)?.email === wanted,
      );
    }

    const total = members.length;
    const paged = members.slice(page.startIndex - 1, page.startIndex - 1 + page.count);
    const resources: Array<Record<string, unknown>> = [];
    for (const member of paged) {
      const user = request.repo.userById(member.userId);
      if (user) resources.push(scimUserResource(user, member.role, member.createdAt));
    }
    return scimResponse(scimListResponse(resources, total, page));
  });

  router.post("/scim/v2/Users", async (request) => {
    const { workspace } = requireScim(request);
    const input = scimUserInput(request.body);
    const record = isRecord(request.body) ? request.body : {};
    const role = roleFromScim(record.roles ?? record.role, "viewer");
    const nowIso = request.now().toISOString();

    if (record.active !== undefined && !scimBooleanValue(record.active, "active")) {
      throw badRequest('A newly provisioned user cannot be inactive; omit "active" or set it to true');
    }

    const existing = request.repo.userByEmail(input.userName);
    if (existing && request.repo.memberRole(workspace.id, existing.id) !== undefined) {
      throw scimConflict(`User "${input.userName}" is already provisioned in this workspace`);
    }
    assertWithinQuota(request.repo, workspace.id, "members", nowIso);

    const { user, created } = ensureScimUser(request, input, nowIso);
    const membership = provisionMember(request, workspace.id, user.id, role, nowIso);
    emitScimEvent(request, workspace.id, "scim.user.provisioned", {
      userId: user.id,
      role: membership.role,
      accountCreated: created,
    });
    return scimResponse(scimUserResource(user, membership.role, membership.createdAt), 201);
  });

  router.get("/scim/v2/Users/:id", async (request) => {
    const { workspace } = requireScim(request);
    const userId = request.params.id as string;
    const membership = request.repo
      .listMembers(workspace.id)
      .find((member) => member.userId === userId);
    const user = request.repo.userById(userId);
    if (!membership || !user) throw notFound("User is not provisioned in this workspace");
    return scimResponse(scimUserResource(user, membership.role, membership.createdAt));
  });

  router.patch("/scim/v2/Users/:id", async (request) => {
    const { workspace } = requireScim(request);
    const userId = request.params.id as string;
    const membership = request.repo
      .listMembers(workspace.id)
      .find((member) => member.userId === userId);
    const user = request.repo.userById(userId);
    if (!membership || !user) throw notFound("User is not provisioned in this workspace");

    const currentRole = membership.role;
    let desiredRole: Role = currentRole;
    let deprovision = false;

    for (const operation of parseScimPatch(request.body)) {
      const path = operation.path.toLowerCase();
      if (path === "") {
        if (!isRecord(operation.value)) {
          throw badRequest("A pathless PATCH operation requires an object value");
        }
        if ("active" in operation.value) {
          deprovision = !scimBooleanValue(operation.value.active, "active");
        }
        if ("roles" in operation.value) {
          desiredRole = roleFromScim(operation.value.roles, currentRole);
        }
        continue;
      }
      if (path === "active") {
        deprovision = operation.op === "remove" || !scimBooleanValue(operation.value, "active");
        continue;
      }
      if (path === "roles" || path === "role") {
        desiredRole = roleFromScim(operation.op === "remove" ? [] : operation.value, currentRole);
        continue;
      }
      // Profile attributes are the IdP's to own; this surface does not rewrite them.
      if (path === "displayname" || path === "username" || path.startsWith("name.")) continue;
      throw badRequest(`Unsupported PATCH path "${operation.path}"`);
    }

    if (currentRole === "owner" && (deprovision || desiredRole !== currentRole)) {
      throw forbidden("SCIM may not modify the workspace owner");
    }

    const nowIso = request.now().toISOString();
    if (deprovision) {
      const { sessionsRevoked } = deprovisionMember(request, workspace.id, userId, nowIso);
      emitScimEvent(request, workspace.id, "scim.user.deprovisioned", { userId, sessionsRevoked });
      return scimResponse({
        ...scimUserResource(user, null, membership.createdAt),
        active: false,
        roles: [],
      });
    }

    if (desiredRole !== currentRole) {
      const updated = provisionMember(request, workspace.id, userId, desiredRole, nowIso);
      emitScimEvent(request, workspace.id, "scim.user.role_changed", {
        userId,
        previousRole: currentRole,
        role: updated.role,
      });
      return scimResponse(scimUserResource(user, updated.role, updated.createdAt));
    }

    return scimResponse(scimUserResource(user, currentRole, membership.createdAt));
  });

  router.get("/scim/v2/Groups", async (request) => {
    const { workspace } = requireScim(request);
    const page = scimPage(request.query);
    const groups = ROLES.map((role) => scimGroupResource(request, workspace.id, role));
    const paged = groups.slice(page.startIndex - 1, page.startIndex - 1 + page.count);
    return scimResponse(scimListResponse(paged, groups.length, page));
  });

  router.get("/scim/v2/Groups/:id", async (request) => {
    const { workspace } = requireScim(request);
    const role = roleFromGroupId(request.params.id as string);
    if (!role) throw notFound("Group not found");
    return scimResponse(scimGroupResource(request, workspace.id, role));
  });

  router.post("/scim/v2/Groups", async (request) => {
    const { workspace } = requireScim(request);
    const record = isRecord(request.body) ? request.body : {};
    const displayName = requireString(record, "displayName", { maxLength: 120 });
    const role = groupRoleFromDisplayName(displayName);
    if (role === "owner") throw forbidden("SCIM groups may never grant owner");

    const memberIds = record.members === undefined ? [] : scimMemberIds(record.members);
    for (const userId of memberIds) {
      if (!request.repo.userById(userId)) throw notFound(`No account with id ${userId}`);
    }
    const newMembers = memberIds.filter(
      (userId) => request.repo.memberRole(workspace.id, userId) === undefined,
    ).length;
    const nowIso = request.now().toISOString();
    if (newMembers > 0) {
      assertWithinQuota(request.repo, workspace.id, "members", nowIso, { requested: newMembers });
    }
    for (const userId of memberIds) {
      provisionMember(request, workspace.id, userId, role, nowIso);
    }
    emitScimEvent(request, workspace.id, "scim.group.updated", {
      group: role,
      added: memberIds,
    });
    return scimResponse(scimGroupResource(request, workspace.id, role), 201);
  });

  router.patch("/scim/v2/Groups/:id", async (request) => {
    const { workspace } = requireScim(request);
    const role = roleFromGroupId(request.params.id as string);
    if (!role) throw notFound("Group not found");
    if (role === "owner") {
      throw forbidden("SCIM groups may never modify the owner role");
    }

    const operations = parseScimPatch(request.body);
    const nowIso = request.now().toISOString();
    const added: string[] = [];
    const removed: string[] = [];

    const applyMembers = (op: "add" | "replace" | "remove", value: string[]): void => {
      if (op === "remove") {
        for (const userId of value) {
          if (request.repo.memberRole(workspace.id, userId) === "owner") {
            throw forbidden("SCIM may not remove the workspace owner");
          }
          request.repo.removeMember(workspace.id, userId);
          request.repo.deleteOidcRoleGrant(workspace.id, userId);
          removed.push(userId);
        }
        return;
      }
      for (const userId of value) {
        if (!request.repo.userById(userId)) throw notFound(`No account with id ${userId}`);
        if (request.repo.memberRole(workspace.id, userId) === undefined) {
          assertWithinQuota(request.repo, workspace.id, "members", nowIso);
        }
        provisionMember(request, workspace.id, userId, role, nowIso);
        added.push(userId);
      }
    };

    for (const operation of operations) {
      const path = operation.path.toLowerCase();
      if (path === "members" || (path === "" && isRecord(operation.value) && "members" in operation.value)) {
        applyMembers(operation.op, scimMemberIds(operation.value));
        continue;
      }
      const single = /^members\[value\s+eq\s+"([^"]+)"\]$/i.exec(operation.path);
      if (single) {
        applyMembers("remove", [single[1] as string]);
        continue;
      }
      if (path === "displayname") {
        throw badRequest("A role group's name is fixed; create or use the matching group instead");
      }
      throw badRequest(`Unsupported PATCH path "${operation.path}"`);
    }

    emitScimEvent(request, workspace.id, "scim.group.updated", { group: role, added, removed });
    return scimResponse(scimGroupResource(request, workspace.id, role));
  });
}

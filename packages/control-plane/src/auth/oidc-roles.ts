/**
 * Group claims to workspace roles.
 *
 * The mapping decides a role at every sign-in and the result is written to the
 * membership, so a change in the directory takes effect on the next login. SSO
 * only rewrites memberships it granted itself: a role an admin set by hand is
 * left alone, and the grant row is dropped so the two never fight again.
 * No claim can ever produce `owner`.
 */

import { ROLE_RANK, type Role } from "../types.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import { OIDC_MAPPABLE_ROLES } from "./oidc-config.ts";

/** The role-mapping fields shared by the OIDC and SAML configurations. */
export interface RoleMappingConfig {
  roleMap: Record<string, Role>;
  defaultRole: Role;
  requiredGroups: string[];
  workspaceSlug: string | null;
}

export interface RoleMapping {
  /** `null` when required-group policy denies access. */
  role: Role | null;
  /** The group that produced the role; `null` when the default applied. */
  group: string | null;
}

export interface AppliedRole {
  workspaceId: string;
  role: Role | null;
  previousRole: Role | null;
}

/**
 * Highest-ranked matching group wins, so a user in both "viewers" and
 * "admins" is an admin regardless of claim order. No match falls back to the
 * configured default, which is never admin.
 */
export function mapGroupsToRole(groups: string[], config: RoleMappingConfig): RoleMapping {
  const present = new Set(groups);
  let best: { role: Role; group: string } | null = null;
  for (const [group, role] of Object.entries(config.roleMap)) {
    if (!present.has(group)) continue;
    if (best === null || ROLE_RANK[role] > ROLE_RANK[best.role]) best = { role, group };
  }
  if (best === null && config.requiredGroups.length > 0 && !groups.some((group) => config.requiredGroups.includes(group))) {
    return { role: null, group: null };
  }
  return best ?? { role: config.defaultRole, group: null };
}

function assertMappable(role: Role): Role {
  return (OIDC_MAPPABLE_ROLES as string[]).includes(role) ? role : "viewer";
}

/**
 * Write the mapped role into the memberships SSO owns, and into the configured
 * workspace. Returns what changed so the caller can record it.
 */
export function applyRoleMapping(input: {
  repo: Repository;
  config: RoleMappingConfig;
  userId: string;
  mapping: RoleMapping;
  nowIso: string;
  /** Error code when the configured workspace no longer exists; defaults to the OIDC code. */
  workspaceMissingCode?: string;
}): AppliedRole[] {
  const { repo, config, userId, mapping, nowIso } = input;
  const workspaceMissingCode = input.workspaceMissingCode ?? "oidc_workspace_missing";
  if (mapping.role === null) {
    const removed: AppliedRole[] = [];
    for (const grant of repo.listOidcRoleGrants(userId)) {
      const current = repo.memberRole(grant.workspaceId, userId);
      if (current === undefined || current === "owner") continue;
      repo.removeMember(grant.workspaceId, userId);
      repo.deleteOidcRoleGrant(grant.workspaceId, userId);
      removed.push({ workspaceId: grant.workspaceId, role: null, previousRole: current });
    }
    return removed;
  }
  const role = assertMappable(mapping.role);
  if (mapping.role !== role) {
    throw new ApiError(500, "oidc_role_invalid", `Refusing to grant "${mapping.role}" from a group claim`);
  }

  const applied: AppliedRole[] = [];
  const granted = new Set<string>();

  for (const grant of repo.listOidcRoleGrants(userId)) {
    granted.add(grant.workspaceId);
    const current = repo.memberRole(grant.workspaceId, userId);
    if (current === undefined) {
      repo.deleteOidcRoleGrant(grant.workspaceId, userId);
      continue;
    }
    // An owner or a role somebody changed by hand is theirs, not SSO's.
    if (current === "owner" || current !== grant.role) {
      repo.deleteOidcRoleGrant(grant.workspaceId, userId);
      continue;
    }
    if (current === role) {
      repo.saveOidcRoleGrant({ workspaceId: grant.workspaceId, userId, role, group: mapping.group, updatedAt: nowIso });
      continue;
    }
    repo.addMember({ workspaceId: grant.workspaceId, userId, role, createdAt: nowIso });
    repo.saveOidcRoleGrant({ workspaceId: grant.workspaceId, userId, role, group: mapping.group, updatedAt: nowIso });
    applied.push({ workspaceId: grant.workspaceId, role, previousRole: current });
  }

  if (config.workspaceSlug && !granted.has(config.workspaceSlug)) {
    const workspace = repo.workspaceBySlug(config.workspaceSlug) ?? repo.workspaceById(config.workspaceSlug);
    if (!workspace) {
      const label = workspaceMissingCode === "oidc_workspace_missing" ? "OIDC_WORKSPACE" : "SAML_WORKSPACE";
      throw new ApiError(409, workspaceMissingCode, `${label} "${config.workspaceSlug}" does not name a workspace`);
    }
    const current = repo.memberRole(workspace.id, userId);
    if (current === undefined) {
      repo.addMember({ workspaceId: workspace.id, userId, role, createdAt: nowIso });
      repo.saveOidcRoleGrant({ workspaceId: workspace.id, userId, role, group: mapping.group, updatedAt: nowIso });
      applied.push({ workspaceId: workspace.id, role, previousRole: null });
    }
  }

  return applied;
}

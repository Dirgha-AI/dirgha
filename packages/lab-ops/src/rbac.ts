/** Role-based access control for lab principals; every decision fails closed. */

export const LAB_ROLES = ["viewer", "operator", "approver", "admin"] as const;
export type LabRole = (typeof LAB_ROLES)[number];

export const LAB_PERMISSIONS = ["read", "execute_shadow", "execute_supervised", "approve", "administer"] as const;
export type LabPermission = (typeof LAB_PERMISSIONS)[number];

/**
 * The role-permission matrix. Roles are cumulative in authority: a viewer can
 * read, an operator can also run shadow executions, an approver can also run
 * supervised executions and approve them, and an admin can also administer.
 */
export const LAB_ROLE_PERMISSIONS: Readonly<Record<LabRole, readonly LabPermission[]>> = Object.freeze({
  viewer: Object.freeze(["read"] as const),
  operator: Object.freeze(["read", "execute_shadow"] as const),
  approver: Object.freeze(["read", "execute_shadow", "execute_supervised", "approve"] as const),
  admin: Object.freeze([...LAB_PERMISSIONS]),
});

export interface Principal {
  readonly principal_id: string;
  readonly tenant_id: string;
  readonly roles: readonly string[];
}

export function isLabRole(value: unknown): value is LabRole {
  return typeof value === "string" && (LAB_ROLES as readonly string[]).includes(value);
}

export function isLabPermission(value: unknown): value is LabPermission {
  return typeof value === "string" && (LAB_PERMISSIONS as readonly string[]).includes(value);
}

/** True only when a known role explicitly carries a known permission. */
export function roleGrants(role: string, permission: string): boolean {
  if (!isLabRole(role) || !isLabPermission(permission)) return false;
  return LAB_ROLE_PERMISSIONS[role].includes(permission);
}

/**
 * Permissions granted to a principal, in LAB_PERMISSIONS order.
 *
 * Unknown roles poison the whole principal: a principal is either entirely
 * well formed or grants nothing. That is deliberate, so a typo or an injected
 * role never widens access.
 */
export function permissionsFor(principal: Principal): LabPermission[] {
  if (!isWellFormedPrincipal(principal)) return [];
  const granted = new Set<LabPermission>();
  for (const role of principal.roles as readonly LabRole[]) {
    for (const permission of LAB_ROLE_PERMISSIONS[role]) granted.add(permission);
  }
  return LAB_PERMISSIONS.filter((permission) => granted.has(permission));
}

/**
 * Authorize a principal for a permission on a resource owned by a tenant.
 * Denies missing or malformed principals, unknown permissions, unknown roles,
 * and any cross-tenant access, regardless of role.
 */
export function authorize(principal: Principal, permission: LabPermission, resourceTenantId: string): boolean {
  if (!isWellFormedPrincipal(principal)) return false;
  if (!isLabPermission(permission)) return false;
  if (typeof resourceTenantId !== "string" || resourceTenantId.trim().length === 0) return false;
  if (principal.tenant_id !== resourceTenantId) return false;
  return principal.roles.some((role) => roleGrants(role, permission));
}

function isWellFormedPrincipal(principal: Principal): boolean {
  if (typeof principal !== "object" || principal === null) return false;
  if (typeof principal.principal_id !== "string" || principal.principal_id.trim().length === 0) return false;
  if (typeof principal.tenant_id !== "string" || principal.tenant_id.trim().length === 0) return false;
  if (!Array.isArray(principal.roles) || principal.roles.length === 0) return false;
  return principal.roles.every((role) => isLabRole(role));
}

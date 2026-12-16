/** Role-based access control for lab principals; every decision fails closed. */
export declare const LAB_ROLES: readonly ["viewer", "operator", "approver", "admin"];
export type LabRole = (typeof LAB_ROLES)[number];
export declare const LAB_PERMISSIONS: readonly ["read", "execute_shadow", "execute_supervised", "approve", "administer"];
export type LabPermission = (typeof LAB_PERMISSIONS)[number];
/**
 * The role-permission matrix. Roles are cumulative in authority: a viewer can
 * read, an operator can also run shadow executions, an approver can also run
 * supervised executions and approve them, and an admin can also administer.
 */
export declare const LAB_ROLE_PERMISSIONS: Readonly<Record<LabRole, readonly LabPermission[]>>;
export interface Principal {
    readonly principal_id: string;
    readonly tenant_id: string;
    readonly roles: readonly string[];
}
export declare function isLabRole(value: unknown): value is LabRole;
export declare function isLabPermission(value: unknown): value is LabPermission;
/** True only when a known role explicitly carries a known permission. */
export declare function roleGrants(role: string, permission: string): boolean;
/**
 * Permissions granted to a principal, in LAB_PERMISSIONS order.
 *
 * Unknown roles poison the whole principal: a principal is either entirely
 * well formed or grants nothing. That is deliberate, so a typo or an injected
 * role never widens access.
 */
export declare function permissionsFor(principal: Principal): LabPermission[];
/**
 * Authorize a principal for a permission on a resource owned by a tenant.
 * Denies missing or malformed principals, unknown permissions, unknown roles,
 * and any cross-tenant access, regardless of role.
 */
export declare function authorize(principal: Principal, permission: LabPermission, resourceTenantId: string): boolean;

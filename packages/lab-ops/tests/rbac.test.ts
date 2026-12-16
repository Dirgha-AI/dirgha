import { describe, expect, it } from "vitest";
import {
  LAB_PERMISSIONS,
  LAB_ROLES,
  LAB_ROLE_PERMISSIONS,
  authorize,
  isLabPermission,
  isLabRole,
  permissionsFor,
  roleGrants,
  type LabPermission,
  type LabRole,
  type Principal,
} from "../src/index.js";

const EXPECTED: Readonly<Record<LabRole, readonly LabPermission[]>> = {
  viewer: ["read"],
  operator: ["read", "execute_shadow"],
  approver: ["read", "execute_shadow", "execute_supervised", "approve"],
  admin: ["read", "execute_shadow", "execute_supervised", "approve", "administer"],
};

function principal(roles: readonly string[], tenant_id = "tenant-a"): Principal {
  return { principal_id: "principal-a", tenant_id, roles };
}

describe("lab roles and permissions", () => {
  it("publishes the stable vocabulary", () => {
    expect(LAB_ROLES).toEqual(["viewer", "operator", "approver", "admin"]);
    expect(LAB_PERMISSIONS).toEqual(["read", "execute_shadow", "execute_supervised", "approve", "administer"]);
    expect(Object.keys(LAB_ROLE_PERMISSIONS).sort()).toEqual([...LAB_ROLES].sort());
  });

  it("maps the role-permission matrix", () => {
    for (const role of LAB_ROLES) {
      expect(LAB_ROLE_PERMISSIONS[role]).toEqual(EXPECTED[role]);
    }
  });

  it("recognizes only known roles and permissions", () => {
    for (const role of LAB_ROLES) expect(isLabRole(role)).toBe(true);
    for (const permission of LAB_PERMISSIONS) expect(isLabPermission(permission)).toBe(true);
    expect(isLabRole("wizard")).toBe(false);
    expect(isLabRole(undefined)).toBe(false);
    expect(isLabPermission("launch")).toBe(false);
    expect(isLabPermission(7)).toBe(false);
  });

  it("allows exactly the matrix entries for a single-tenant principal", () => {
    for (const role of LAB_ROLES) {
      for (const permission of LAB_PERMISSIONS) {
        const expected = EXPECTED[role].includes(permission);
        expect(authorize(principal([role]), permission, "tenant-a"), `${role} ${permission}`).toBe(expected);
        expect(roleGrants(role, permission), `${role} ${permission}`).toBe(expected);
      }
    }
  });

  it("denies cross-tenant access even for an admin", () => {
    expect(authorize(principal(["admin"]), "administer", "tenant-b")).toBe(false);
    expect(authorize(principal(["admin"]), "read", "tenant-b")).toBe(false);
    expect(authorize(principal(["admin"]), "read", "tenant-a")).toBe(true);
    expect(authorize(principal(["admin"]), "read", "")).toBe(false);
  });

  it("denies unknown roles even when a known role is also present", () => {
    expect(authorize(principal(["admin", "wizard"]), "read", "tenant-a")).toBe(false);
    expect(authorize(principal(["wizard"]), "read", "tenant-a")).toBe(false);
    expect(permissionsFor(principal(["admin", "wizard"]))).toEqual([]);
    expect(roleGrants("wizard", "read")).toBe(false);
  });

  it("denies unknown permissions", () => {
    expect(authorize(principal(["admin"]), "launch" as LabPermission, "tenant-a")).toBe(false);
    expect(authorize(principal(["admin"]), undefined as unknown as LabPermission, "tenant-a")).toBe(false);
  });

  it("denies missing and malformed principals", () => {
    expect(authorize(undefined as unknown as Principal, "read", "tenant-a")).toBe(false);
    expect(authorize(null as unknown as Principal, "read", "tenant-a")).toBe(false);
    expect(authorize({} as Principal, "read", "tenant-a")).toBe(false);
    expect(authorize({ principal_id: "", tenant_id: "tenant-a", roles: ["admin"] }, "read", "tenant-a")).toBe(false);
    expect(authorize({ principal_id: "p", tenant_id: "", roles: ["admin"] }, "read", "tenant-a")).toBe(false);
    expect(authorize(principal([]), "read", "tenant-a")).toBe(false);
    expect(authorize({ ...principal(["admin"]), roles: "admin" } as unknown as Principal, "read", "tenant-a")).toBe(false);
  });

  it("summarizes granted permissions in canonical order", () => {
    expect(permissionsFor(principal(["admin"]))).toEqual([...LAB_PERMISSIONS]);
    expect(permissionsFor(principal(["viewer", "approver"]))).toEqual(["read", "execute_shadow", "execute_supervised", "approve"]);
    expect(permissionsFor(principal([]))).toEqual([]);
    expect(permissionsFor(undefined as unknown as Principal)).toEqual([]);
  });
});

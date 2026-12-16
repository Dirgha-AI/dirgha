import { describe, expect, it } from "vitest";
import {
  LAB_FEATURES,
  LabOpsError,
  StaticEntitlementProvider,
  type EntitlementProvider,
  type LabOpsErrorCode,
} from "../src/index.js";

function expectCode(action: () => unknown, code: LabOpsErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LabOpsError);
    expect((error as LabOpsError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

describe("StaticEntitlementProvider", () => {
  it("serves configured flags, sorted, and defaults everything unknown to false", () => {
    const provider: EntitlementProvider = new StaticEntitlementProvider({ flags: { rbac: true, tenancy: false, audit_export: true } });
    expect(provider.provider_id).toBe("static");
    expect(provider.featureFlags()).toEqual({ audit_export: true, rbac: true, tenancy: false });
    expect(provider.isEnabled("rbac")).toBe(true);
    expect(provider.isEnabled("tenancy")).toBe(false);
    expect(provider.isEnabled("scheduled_execution")).toBe(false);
    expect(provider.isEnabled("constructor")).toBe(false);
    expect(LAB_FEATURES).toContain("audit_export");
  });

  it("merges per-tenant overrides over defaults", () => {
    const provider = new StaticEntitlementProvider({
      provider_id: "static-test",
      flags: { rbac: true, audit_export: false },
      tenant_flags: { "tenant-a": { audit_export: true, scheduled_execution: true } },
    });
    expect(provider.featureFlags({ tenant_id: "tenant-a" })).toEqual({
      audit_export: true,
      rbac: true,
      scheduled_execution: true,
    });
    expect(provider.featureFlags({ tenant_id: "tenant-b" })).toEqual({ audit_export: false, rbac: true });
    expect(provider.featureFlags()).toEqual({ audit_export: false, rbac: true });
  });

  it("requireFeature fails closed with ENTITLEMENT_DENIED", () => {
    const provider = new StaticEntitlementProvider({ flags: { rbac: true } });
    expect(() => provider.requireFeature("rbac")).not.toThrow();
    expectCode(() => provider.requireFeature("audit_export"), "ENTITLEMENT_DENIED");
    expectCode(() => provider.requireFeature("audit_export", { tenant_id: "tenant-a" }), "ENTITLEMENT_DENIED");
  });

  it("rejects malformed flags, feature names and contexts", () => {
    expectCode(() => new StaticEntitlementProvider({ flags: { rbac: "yes" } as unknown as Record<string, boolean> }), "INVALID_INPUT");
    expectCode(() => new StaticEntitlementProvider({ flags: { "": true } }), "INVALID_INPUT");
    expectCode(() => new StaticEntitlementProvider({ tenant_flags: { "": { rbac: true } } }), "INVALID_INPUT");
    const provider = new StaticEntitlementProvider({ flags: { rbac: true } });
    expectCode(() => provider.isEnabled(""), "INVALID_INPUT");
    expectCode(() => provider.featureFlags({ tenant_id: "" }), "INVALID_INPUT");
  });

  it("returns defensive snapshots", () => {
    const provider = new StaticEntitlementProvider({ flags: { rbac: true } });
    const flags = provider.featureFlags() as Record<string, boolean>;
    flags.rbac = false;
    flags.audit_export = true;
    expect(provider.isEnabled("rbac")).toBe(true);
    expect(provider.isEnabled("audit_export")).toBe(false);
  });
});

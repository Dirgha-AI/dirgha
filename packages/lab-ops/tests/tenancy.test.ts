import { describe, expect, it } from "vitest";
import {
  LabOpsError,
  TenantRegistry,
  validateSiteRecord,
  validateTenantRecord,
  type LabOpsErrorCode,
  type SiteRecord,
  type TenantRecord,
} from "../src/index.js";

const NOW = "2026-12-16T10:00:00.000Z";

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

function seeded(): TenantRegistry {
  const registry = new TenantRegistry();
  registry.addTenant({ tenant_id: "tenant-a", name: "Alpha Labs", created_at: NOW });
  registry.addTenant({ tenant_id: "tenant-b", name: "Beta Labs" });
  registry.addSite({ site_id: "site-a", tenant_id: "tenant-a", name: "Alpha North" });
  registry.addSite({ site_id: "site-b", tenant_id: "tenant-b", name: "Beta South" });
  return registry;
}

describe("tenant and site validation", () => {
  it("accepts well-formed tenant records", () => {
    expect(validateTenantRecord({ tenant_id: "tenant-a", name: "Alpha", created_at: NOW })).toEqual([]);
    expect(validateTenantRecord({ tenant_id: "tenant-a", name: "Alpha" })).toEqual([]);
  });

  it("reports every malformed tenant field", () => {
    expect(validateTenantRecord(null)).toEqual(["tenant record must be an object"]);
    expect(validateTenantRecord({ tenant_id: "", name: "" })).toEqual([
      "tenant_id must be a non-empty string",
      "name must be a non-empty string",
    ]);
    expect(validateTenantRecord({ tenant_id: "tenant-a", name: "Alpha", created_at: "not-a-date" })).toEqual([
      "created_at must be a valid timestamp",
    ]);
  });

  it("reports malformed site fields", () => {
    expect(validateSiteRecord([])).toEqual(["site record must be an object"]);
    expect(validateSiteRecord({ site_id: " ", tenant_id: 7, name: "" })).toEqual([
      "site_id must be a non-empty string",
      "tenant_id must be a non-empty string",
      "name must be a non-empty string",
    ]);
    expect(validateSiteRecord({ site_id: "site-a", tenant_id: "tenant-a", name: "North" })).toEqual([]);
  });
});

describe("TenantRegistry", () => {
  it("adds and lists tenants deterministically", () => {
    const registry = seeded();
    expect(registry.listTenants().map((tenant) => tenant.tenant_id)).toEqual(["tenant-a", "tenant-b"]);
    expect(registry.getTenant("tenant-a")).toEqual({ tenant_id: "tenant-a", name: "Alpha Labs", created_at: NOW });
    expect(registry.getTenant("missing")).toBeUndefined();
  });

  it("refuses duplicate tenant ids", () => {
    const registry = seeded();
    expectCode(() => registry.addTenant({ tenant_id: "tenant-a", name: "Again" }), "TENANT_ALREADY_EXISTS");
    expect(registry.listTenants()).toHaveLength(2);
  });

  it("requires an existing tenant and globally unique site ids", () => {
    const registry = seeded();
    expectCode(() => registry.addSite({ site_id: "site-x", tenant_id: "tenant-x", name: "Orphan" }), "TENANT_NOT_FOUND");
    expectCode(() => registry.addSite({ site_id: "site-a", tenant_id: "tenant-b", name: "Reused" }), "SITE_ALREADY_EXISTS");
    expectCode(() => registry.addSite({ site_id: "", tenant_id: "tenant-a", name: "Bad" }), "INVALID_INPUT");
  });

  it("lists sites only for the requested tenant", () => {
    const registry = seeded();
    registry.addSite({ site_id: "site-a2", tenant_id: "tenant-a", name: "Alpha South" });
    expect(registry.listSites("tenant-a").map((site) => site.site_id)).toEqual(["site-a", "site-a2"]);
    expect(registry.listSites("tenant-b").map((site) => site.site_id)).toEqual(["site-b"]);
    expectCode(() => registry.listSites("tenant-missing"), "TENANT_NOT_FOUND");
  });

  it("isolates tenants: one tenant cannot read another tenant's site", () => {
    const registry = seeded();
    expectCode(() => registry.getSite("site-a", "tenant-b"), "TENANT_ACCESS_DENIED");
    expectCode(() => registry.getSite("site-b", "tenant-a"), "TENANT_ACCESS_DENIED");
    expect(registry.getSite("site-a", "tenant-a")).toMatchObject({ site_id: "site-a", tenant_id: "tenant-a" });
    expect(registry.listSites("tenant-b").some((site) => site.tenant_id === "tenant-a")).toBe(false);
    expectCode(() => registry.getSite("missing", "tenant-a"), "SITE_NOT_FOUND");
  });

  it("keeps each instrument at exactly one site", () => {
    const registry = seeded();
    expect(registry.assignInstrument("instrument-a", "site-a")).toEqual({ instrument_id: "instrument-a", site_id: "site-a" });
    expect(registry.assignInstrument("instrument-a", "site-a")).toEqual({ instrument_id: "instrument-a", site_id: "site-a" });
    expect(registry.instrumentSite("instrument-a")).toBe("site-a");
    expectCode(() => registry.assignInstrument("instrument-a", "site-b"), "INSTRUMENT_ALREADY_ASSIGNED");
    expectCode(() => registry.assignInstrument("instrument-b", "site-missing"), "SITE_NOT_FOUND");
    expect(registry.instrumentSite("instrument-b")).toBeUndefined();
  });

  it("returns defensive snapshots", () => {
    const registry = seeded();
    const tenant = registry.getTenant("tenant-a") as { name: string };
    tenant.name = "mutated";
    const site = registry.getSite("site-a", "tenant-a") as { name: string };
    site.name = "mutated";
    expect(registry.getTenant("tenant-a")?.name).toBe("Alpha Labs");
    expect(registry.getSite("site-a", "tenant-a").name).toBe("Alpha North");
  });

  it("round-trips typed records without leaking extra fields", () => {
    const registry = new TenantRegistry();
    const input = { tenant_id: "tenant-a", name: "Alpha", extra: "ignored" } as TenantRecord;
    const stored = registry.addTenant(input) as TenantRecord & { extra?: string };
    expect(stored.extra).toBeUndefined();
    const site = registry.addSite({ site_id: "site-a", tenant_id: "tenant-a", name: "North", extra: true } as SiteRecord) as SiteRecord & { extra?: boolean };
    expect(site.extra).toBeUndefined();
  });
});

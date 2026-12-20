import { describe, expect, it, vi } from "vitest";

import type { ExtensionManifest } from "../manager/extensionManifest";
import type {
  ExtensionRegistryClient,
  InstalledExtension,
} from "../manager/extensionRegistry";
import { catalogManifestMismatch, installCatalogEntry } from "./installCatalogEntry";
import type { MarketplaceCatalogDetail } from "./marketplaceCatalog";

const installed: InstalledExtension = {
  id: "acme.review-tools",
  name: "Review tools",
  version: "1.2.0",
  description: "Review code changes",
  enabled: false,
  capabilities: ["tools:provide", "filesystem:read"],
  source: "local",
  updateAvailable: null,
  error: null,
};

function manifest(overrides: Partial<ExtensionManifest> = {}): ExtensionManifest {
  return {
    schema: "dirgha.extension/1",
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    entry: "index.mjs",
    capabilities: ["tools:provide", "filesystem:read"],
    ...overrides,
  };
}

function detail(overrides: Partial<MarketplaceCatalogDetail> = {}): MarketplaceCatalogDetail {
  return {
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    publisher: "Acme",
    capabilities: ["tools:provide", "filesystem:read"],
    manifest: JSON.stringify(manifest()),
    ...overrides,
  };
}

function registry(
  overrides: Partial<ExtensionRegistryClient> = {},
): ExtensionRegistryClient {
  return {
    availability: { available: true },
    list: vi.fn(async () => ({ extensions: [installed] })),
    installFromManifest: vi.fn(async () => ({ extensions: [installed] })),
    installFromPackage: vi.fn(async () => ({ extensions: [installed] })),
    setEnabled: vi.fn(async () => ({ extensions: [installed] })),
    update: vi.fn(async () => ({ extensions: [installed] })),
    remove: vi.fn(async () => ({ extensions: [] })),
    ...overrides,
  };
}

describe("installCatalogEntry", () => {
  it("installs the catalog manifest through the registry", async () => {
    const client = registry();
    const result = await installCatalogEntry(client, detail());

    expect(result.status).toBe("installed");
    if (result.status !== "installed") throw new Error("expected installed");
    expect(result.manifest).toEqual(manifest());
    expect(result.snapshot.extensions).toEqual([installed]);
    expect(client.installFromManifest).toHaveBeenCalledTimes(1);
    expect(client.installFromManifest).toHaveBeenCalledWith(manifest());
  });

  it("reports a registry failure instead of claiming success", async () => {
    const client = registry({
      installFromManifest: vi.fn(async () => {
        throw new Error("host refused the package");
      }),
    });
    const result = await installCatalogEntry(client, detail());
    expect(result).toEqual({
      status: "failed",
      message: expect.stringContaining("host refused the package"),
    });
  });

  it("reports an unavailable registry without calling it", async () => {
    const client = registry({
      availability: { available: false, reason: "no extension host" },
    });
    const result = await installCatalogEntry(client, detail());
    expect(result).toEqual({ status: "unavailable", reason: "no extension host" });
    expect(client.installFromManifest).not.toHaveBeenCalled();
  });

  it("refuses a manifest the catalog did not describe", async () => {
    const client = registry();
    const result = await installCatalogEntry(
      client,
      detail({ manifest: JSON.stringify(manifest({ id: "other.tools" })) }),
    );
    expect(result).toEqual({
      status: "failed",
      message: expect.stringMatching(/does not match the manifest it would install/),
    });
    expect(client.installFromManifest).not.toHaveBeenCalled();
  });

  it("refuses an invalid manifest text without calling the registry", async () => {
    const client = registry();
    const result = await installCatalogEntry(client, detail({ manifest: "{" }));
    expect(result).toEqual({
      status: "failed",
      message: expect.stringMatching(/does not carry a valid manifest/),
    });
    expect(client.installFromManifest).not.toHaveBeenCalled();
  });
});

describe("catalogManifestMismatch", () => {
  it("accepts the same id, version and capability set in any order", () => {
    expect(catalogManifestMismatch(detail(), manifest())).toBeNull();
    expect(
      catalogManifestMismatch(
        detail({ capabilities: ["filesystem:read", "tools:provide"] }),
        manifest(),
      ),
    ).toBeNull();
  });

  it.each([
    ["a different id", detail({ id: "other.tools" }), /catalog id/],
    ["a different version", detail({ version: "2.0.0" }), /catalog offers 2\.0\.0/],
    ["different capabilities", detail({ capabilities: ["tools:provide"] }), /different capabilities/],
  ])("refuses %s", (_case, entry, message) => {
    expect(catalogManifestMismatch(entry, manifest())).toMatch(message as RegExp);
  });
});

import { describe, expect, it, vi } from "vitest";

import type { ExtensionManifest } from "./extensionManifest";
import {
  EXTENSION_BRIDGE_FAILED,
  EXTENSION_BRIDGE_INVALID,
  EXTENSION_BRIDGE_COMMAND,
  EXTENSION_REGISTRY_UNAVAILABLE,
  ExtensionRegistryError,
  createBridgeExtensionRegistry,
  parseExtensionSnapshot,
  resolveExtensionRegistry,
  type InstalledExtension,
} from "./extensionRegistry";

const manifest: ExtensionManifest = {
  schema: "dirgha.extension/1",
  id: "acme.review-tools",
  name: "Review tools",
  version: "1.2.0",
  description: "Review code changes",
  entry: "index.mjs",
  capabilities: ["tools:provide", "filesystem:read"],
};

function installed(overrides: Partial<InstalledExtension> = {}): InstalledExtension {
  return {
    id: "acme.review-tools",
    name: "Review tools",
    version: "1.2.0",
    description: "Review code changes",
    enabled: false,
    capabilities: ["tools:provide"],
    source: "local",
    updateAvailable: null,
    error: null,
    ...overrides,
  };
}

function snapshot(...extensions: InstalledExtension[]) {
  return { extensions };
}

const METHODS = [
  "list",
  "installFromManifest",
  "installFromPackage",
  "setEnabled",
  "update",
  "remove",
] as const;

describe("fail-closed resolution", () => {
  it("rejects every operation when no registry or bridge is configured", async () => {
    const client = resolveExtensionRegistry();
    expect(client.availability.available).toBe(false);
    if (client.availability.available) throw new Error("expected unavailable");
    expect(client.availability.reason).toMatch(/No extension registry or native bridge/);

    for (const method of METHODS) {
      await expect(
        (client[method] as (...args: unknown[]) => Promise<unknown>)(),
      ).rejects.toMatchObject({
        code: EXTENSION_REGISTRY_UNAVAILABLE,
        name: "ExtensionRegistryUnavailableError",
      });
    }
  });

  it("stays unavailable when only a registry origin is known", async () => {
    const client = resolveExtensionRegistry({ registryUrl: "https://registry.example" });
    expect(client.availability.available).toBe(false);
    if (client.availability.available) throw new Error("expected unavailable");
    expect(client.availability.reason).toMatch(/does not download or unpack/);
    await expect(client.list()).rejects.toMatchObject({
      code: EXTENSION_REGISTRY_UNAVAILABLE,
    });
  });

  it("uses the bridge when one is configured", () => {
    const invoke = vi.fn(async () => snapshot());
    const client = resolveExtensionRegistry({ bridge: { invoke } });
    expect(client.availability).toEqual({ available: true });
  });
});

describe("bridge client", () => {
  it("maps each operation to one bridge action", async () => {
    const invoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
      expect(command).toBe(EXTENSION_BRIDGE_COMMAND);
      return snapshot(installed());
    });
    const client = createBridgeExtensionRegistry({ invoke });

    await client.list();
    await client.installFromManifest(manifest);
    await client.installFromPackage("/tmp/review-tools.zip");
    await client.setEnabled("acme.review-tools", true, ["tools:provide"]);
    await client.update("acme.review-tools");
    await client.remove("acme.review-tools");

    expect(invoke.mock.calls).toEqual([
      [EXTENSION_BRIDGE_COMMAND, { action: "list" }],
      [EXTENSION_BRIDGE_COMMAND, { action: "install", source: "manifest", manifest }],
      [EXTENSION_BRIDGE_COMMAND, { action: "install", source: "package", path: "/tmp/review-tools.zip" }],
      [
        EXTENSION_BRIDGE_COMMAND,
        {
          action: "set-enabled",
          extensionId: "acme.review-tools",
          enabled: true,
          acknowledgedCapabilities: ["tools:provide"],
        },
      ],
      [EXTENSION_BRIDGE_COMMAND, { action: "update", extensionId: "acme.review-tools" }],
      [EXTENSION_BRIDGE_COMMAND, { action: "remove", extensionId: "acme.review-tools" }],
    ]);
  });

  it("turns a throwing bridge into a named registry error", async () => {
    const client = createBridgeExtensionRegistry({
      invoke: async () => {
        throw new Error("command extension_registry not found");
      },
    });
    await expect(client.list()).rejects.toMatchObject({
      code: EXTENSION_BRIDGE_FAILED,
      message: expect.stringContaining("command extension_registry not found"),
    });
  });

  it("refuses a snapshot with an unknown capability", async () => {
    const client = createBridgeExtensionRegistry({
      invoke: async () => snapshot(installed({ capabilities: ["shell:root" as never] })),
    });
    await expect(client.list()).rejects.toMatchObject({
      code: EXTENSION_BRIDGE_INVALID,
      message: expect.stringContaining("cannot display"),
    });
  });
});

describe("snapshot validation", () => {
  it("normalises capability order and keeps update metadata", () => {
    const parsed = parseExtensionSnapshot(
      snapshot(
        installed({
          capabilities: ["filesystem:read", "tools:provide", "tools:provide"],
          updateAvailable: { version: "1.3.0" },
          enabled: true,
        }),
      ),
    );
    expect(parsed.extensions[0].capabilities).toEqual([
      "tools:provide",
      "filesystem:read",
    ]);
    expect(parsed.extensions[0].updateAvailable).toEqual({ version: "1.3.0" });
    expect(parsed.extensions[0].enabled).toBe(true);
  });

  it.each([
    ["no snapshot object", null, /no snapshot object/],
    ["no extensions array", {}, /no extensions array/],
    ["a non-object row", { extensions: [null] }, /is not an object/],
    ["a missing id", snapshot(installed({ id: "" })), /has no id/],
    ["a missing name", snapshot(installed({ name: "" })), /has no name/],
    ["an unreadable version", snapshot(installed({ version: "latest" })), /readable version/],
    ["a non-boolean enabled", snapshot(installed({ enabled: "yes" as never })), /enabled flag/],
    ["an unknown source", snapshot(installed({ source: "cloud" as never })), /unknown source/],
    ["an update without a version", snapshot(installed({ updateAvailable: {} as never })), /update with no readable version/],
    ["a non-string error", snapshot(installed({ error: 3 as never })), /activation error/],
    ["a non-array capability list", snapshot(installed({ capabilities: "tools:provide" as never })), /no capabilities array/],
  ])("refuses %s", (_case, value, message) => {
    expect(() => parseExtensionSnapshot(value)).toThrow(ExtensionRegistryError);
    expect(() => parseExtensionSnapshot(value)).toThrow(message as RegExp);
  });

  it("refuses a capability the client cannot describe", () => {
    expect(() =>
      parseExtensionSnapshot(snapshot(installed({ capabilities: ["network:root" as never] }))),
    ).toThrow(/cannot display/);
  });
});

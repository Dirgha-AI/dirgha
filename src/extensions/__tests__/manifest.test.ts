/**
 * Plugin manifests: strict validation, install/disable/uninstall from a
 * local manifest path, and permission gating. Each test gets its own
 * temp plugin root; nothing touches the real ~/.dirgha.
 */

import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PluginManager,
  PluginManifestError,
  PluginPermissionError,
  validatePluginManifest,
  type PluginPermission,
} from "../manifest.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-plugins-"));
  dirs.push(dir);
  return dir;
}

const VALID = {
  name: "team-tools",
  version: "1.2.0",
  description: "Custom tools",
  tools: [
    { name: "deploy", description: "Deploy the current project" },
    { name: "rollback", description: "Roll a deployment back" },
  ],
  permissions: ["fs:read", "shell"],
};

async function writeManifest(dir: string, manifest: unknown, name = "manifest.json") {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(manifest), "utf8");
  return path;
}

describe("validatePluginManifest", () => {
  it("accepts a valid manifest", () => {
    const result = validatePluginManifest(VALID);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.name).toBe("team-tools");
      expect(result.manifest.tools).toHaveLength(2);
    }
  });

  it("rejects unknown fields, bad names/versions and non-objects", () => {
    expect(validatePluginManifest([]).ok).toBe(false);
    const unknown = validatePluginManifest({ ...VALID, permisions: [] });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors.join()).toMatch(/unknown field "permisions"/);

    expect(validatePluginManifest({ ...VALID, name: "../escape" }).ok).toBe(false);
    expect(validatePluginManifest({ ...VALID, name: "Bad Name" }).ok).toBe(false);
    expect(validatePluginManifest({ ...VALID, version: "1.2" }).ok).toBe(false);
  });

  it("rejects duplicate/invalid tools and unknown permissions", () => {
    const dup = validatePluginManifest({
      ...VALID,
      tools: [
        { name: "x", description: "one" },
        { name: "x", description: "two" },
      ],
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join()).toMatch(/duplicate tool name/);

    expect(
      validatePluginManifest({
        ...VALID,
        tools: [{ name: "bad name", description: "x" }],
      }).ok,
    ).toBe(false);
    expect(
      validatePluginManifest({ ...VALID, permissions: ["root"] }).ok,
    ).toBe(false);
    expect(
      validatePluginManifest({ ...VALID, permissions: ["shell", "shell"] }).ok,
    ).toBe(false);
  });
});

describe("PluginManager", () => {
  it("installs from a local path, lists, disables and re-enables", async () => {
    const root = join(await tempDir(), "plugins");
    const manifestPath = await writeManifest(await tempDir(), VALID);
    const manager = new PluginManager({ rootDir: root });

    const installed = await manager.install(manifestPath);
    expect(installed.enabled).toBe(true);
    expect(installed.source).toBe(manifestPath);
    expect(await manager.list()).toHaveLength(1);

    await manager.disable("team-tools");
    expect((await manager.get("team-tools"))?.enabled).toBe(false);
    expect(await manager.listEnabledTools()).toEqual([]);

    await manager.enable("team-tools");
    expect((await manager.get("team-tools"))?.enabled).toBe(true);
    expect(await manager.listEnabledTools()).toHaveLength(2);
  });

  it("gates permissions: installs disabled, enable fails closed, authorize denies", async () => {
    const root = join(await tempDir(), "plugins");
    const manifestPath = await writeManifest(await tempDir(), VALID);
    const manager = new PluginManager({
      rootDir: root,
      allowedPermissions: ["fs:read"] satisfies PluginPermission[],
    });

    const installed = await manager.install(manifestPath);
    expect(installed.enabled).toBe(false);
    await expect(manager.enable("team-tools")).rejects.toBeInstanceOf(
      PluginPermissionError,
    );
    expect(await manager.authorize("team-tools", "shell")).toBe(false);
    expect(await manager.authorize("team-tools", "fs:read")).toBe(false); // still disabled
    expect(await manager.listEnabledTools()).toEqual([]);
  });

  it("authorizes only enabled plugins that declare an allowed permission", async () => {
    const root = join(await tempDir(), "plugins");
    const manifestPath = await writeManifest(await tempDir(), VALID);
    const manager = new PluginManager({ rootDir: root });

    await manager.install(manifestPath);
    expect(await manager.authorize("team-tools", "shell")).toBe(true);
    expect(await manager.authorize("team-tools", "network")).toBe(false); // not declared
    await manager.disable("team-tools");
    expect(await manager.authorize("team-tools", "shell")).toBe(false);
  });

  it("rejects an invalid manifest without writing anything", async () => {
    const root = join(await tempDir(), "plugins");
    const manifestPath = await writeManifest(await tempDir(), {
      ...VALID,
      version: "nope",
    });
    const manager = new PluginManager({ rootDir: root });
    await expect(manager.install(manifestPath)).rejects.toBeInstanceOf(
      PluginManifestError,
    );
    await expect(readdir(root)).rejects.toThrow();
  });

  it("reports unreadable manifests as manifest errors", async () => {
    const manager = new PluginManager({ rootDir: join(await tempDir(), "plugins") });
    await expect(manager.install("/definitely/missing/manifest.json")).rejects.toBeInstanceOf(
      PluginManifestError,
    );
  });

  it("reinstall preserves enabled state when permissions still pass", async () => {
    const root = join(await tempDir(), "plugins");
    const source = await tempDir();
    const manager = new PluginManager({ rootDir: root });
    await manager.install(await writeManifest(source, VALID));
    await manager.disable("team-tools");
    await manager.install(await writeManifest(source, { ...VALID, version: "1.3.0" }));
    const plugin = await manager.get("team-tools");
    expect(plugin?.enabled).toBe(false);
    expect(plugin?.manifest.version).toBe("1.3.0");
  });

  it("uninstalls and reports missing plugins", async () => {
    const root = join(await tempDir(), "plugins");
    const manager = new PluginManager({ rootDir: root });
    await manager.install(await writeManifest(await tempDir(), VALID));
    expect(await manager.uninstall("team-tools")).toBe(true);
    expect(await manager.uninstall("team-tools")).toBe(false);
    expect(await manager.list()).toEqual([]);
    expect(await manager.get("team-tools")).toBeUndefined();
  });
});

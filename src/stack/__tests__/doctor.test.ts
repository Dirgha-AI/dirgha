import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signStackArtifact } from "../artifacts.js";
import { doctorStack, doctorStackStrict } from "../doctor.js";
import { createLockfile } from "../lockfile.js";
import type { StackManifest, StackModuleManifest } from "../types.js";
import { availableModules, DIGEST, moduleManifest, OTHER_DIGEST, stackManifest } from "./fixtures.js";

describe("stack doctor", () => {
  it("reports compatibility and declared health metadata without claiming startup", () => {
    const modules = availableModules();
    modules[0] = moduleManifest({
      health: { healthy: true, message: "ready", details: { engine: "wasm" } },
    });
    modules[1] = moduleManifest({
      name: "arniko",
      version: "0.3.0",
      artifact: { digest: "sha256:fedcba9876543210fedcba9876543210", signatureRef: "release-signing-key" },
      health: { healthy: true },
    });
    const report = doctorStack(stackManifest(), modules);
    expect(report.ok).toBe(true);
    expect(report.lifecycle).toBe("not-started");
    expect(report.compatibility.every((entry) => entry.compatible)).toBe(true);
    expect(report.health).toEqual([
      { name: "lokahi", status: "healthy", message: "ready", details: { engine: "wasm" } },
      { name: "arniko", status: "healthy" },
    ]);
  });

  it("marks absent health metadata unknown instead of healthy", () => {
    const report = doctorStack(stackManifest(), availableModules());
    expect(report.ok).toBe(true);
    expect(report.health.every((entry) => entry.status === "unknown")).toBe(true);
    expect(report.warnings.filter((warning) => warning.includes("health metadata not reported"))).toHaveLength(2);
    expect(report.warnings.filter((warning) => warning.includes("artifact."))).toHaveLength(4);
  });

  it("fails closed when a module reports unhealthy", () => {
    const modules = availableModules();
    modules[0] = moduleManifest({ health: { healthy: false, message: "gate unavailable" } });
    const report = doctorStack(stackManifest(), modules);
    expect(report.ok).toBe(false);
    expect(report.health[0]).toMatchObject({ status: "unhealthy", message: "gate unavailable" });
  });

  it("fails closed when a required module is missing", () => {
    const report = doctorStack(stackManifest(), [moduleManifest()]);
    expect(report.ok).toBe(false);
    expect(report.errors).toContain("missing module: arniko");
    expect(report.health[1]).toMatchObject({ status: "unknown", message: "module unavailable" });
  });
});

describe("stack doctor --strict", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })));
  });

  async function signedStack(manifestOverrides: Partial<StackManifest> = {}): Promise<{
    directory: string;
    manifest: StackManifest;
    module: StackModuleManifest;
    publicPem: string;
    privatePem: string;
  }> {
    const directory = await mkdtemp(join(tmpdir(), "dirgha-stack-doctor-"));
    directories.push(directory);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const bytes = Buffer.from("lokahi artifact bytes\n");
    await writeFile(join(directory, "lokahi.bin"), bytes);
    const module: StackModuleManifest = {
      ...moduleManifest(),
      artifact: { ...signStackArtifact(bytes, privatePem, "release-key"), path: "lokahi.bin" },
    };
    const manifest: StackManifest = {
      ...stackManifest(),
      modules: { lokahi: { version: "1.4.0", api: 1 } },
      controlPlane: { enabled: false },
      ...manifestOverrides,
    };
    return { directory, manifest, module, publicPem, privatePem };
  }

  it("passes on a good signed stack, with or without trusted keys", async () => {
    const { directory, manifest, module, publicPem } = await signedStack();
    const withoutKeys = await doctorStackStrict(manifest, [module], { registryDir: directory });
    expect(withoutKeys.ok).toBe(true);
    expect(withoutKeys.checks).toContainEqual(
      expect.objectContaining({ name: "stack.content:lokahi", status: "pass" }),
    );
    const withKeys = await doctorStackStrict(manifest, [module], {
      registryDir: directory,
      keys: { "release-key": publicPem },
    });
    expect(withKeys.ok).toBe(true);
    expect(withKeys.checks).toContainEqual(
      expect.objectContaining({ name: "stack.signature", status: "pass" }),
    );
  });

  it("fails by name when a module is missing", async () => {
    const { directory, manifest } = await signedStack();
    const report = await doctorStackStrict(manifest, [], { registryDir: directory });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("missing module: lokahi");
  });

  it("fails by name on an incompatible version range", async () => {
    const { directory, module } = await signedStack();
    const manifest: StackManifest = {
      ...stackManifest(),
      modules: { lokahi: { version: "^2.0.0", api: 1 } },
      controlPlane: { enabled: false },
    };
    const report = await doctorStackStrict(manifest, [module], { registryDir: directory });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("does not satisfy range ^2.0.0");
  });

  it("fails by name on an unsigned artifact when refuseUnsigned is set", async () => {
    const { directory, module } = await signedStack({ compatibility: { refuseUnsigned: true } });
    const unsigned: StackModuleManifest = {
      ...module,
      artifact: { ...module.artifact, signature: undefined },
    };
    const manifest: StackManifest = {
      ...stackManifest(),
      modules: { lokahi: { version: "1.4.0", api: 1 } },
      controlPlane: { enabled: false },
      compatibility: { refuseUnsigned: true },
    };
    const report = await doctorStackStrict(manifest, [unsigned], { registryDir: directory });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("REFUSE_UNSIGNED: module lokahi");
  });

  it("fails by name when one artifact byte is mutated", async () => {
    const { directory, manifest, module } = await signedStack();
    await writeFile(join(directory, "lokahi.bin"), "mutated bytes\n");
    const report = await doctorStackStrict(manifest, [module], { registryDir: directory });
    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        name: "stack.content:lokahi",
        status: "fail",
      }),
    );
    expect(report.errors.join(" ")).toContain("module lokahi artifact content digest mismatch");
  });

  it("fails by name when the control plane is unreachable", async () => {
    const { directory, manifest, module } = await signedStack({
      controlPlane: { enabled: true, requiredForEnforcement: true },
      services: {
        "control-plane": {
          command: ["node", "-e", "setInterval(() => {}, 1000)"],
          health: { type: "http", url: "http://127.0.0.1:1/health" },
        },
      },
    });
    const report = await doctorStackStrict(manifest, [module], {
      registryDir: directory,
      healthTimeoutMs: 300,
    });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("control plane unreachable");
  });

  it("fails by name on a stale (expired) policy", async () => {
    const { directory, module } = await signedStack({
      policy: { pack: "team-default/1", mode: "enforce", expiresAt: "2000-01-01T00:00:00.000Z" },
    });
    const report = await doctorStackStrict(
      {
        ...stackManifest(),
        modules: { lokahi: { version: "1.4.0", api: 1 } },
        controlPlane: { enabled: false },
        policy: { pack: "team-default/1", mode: "enforce", expiresAt: "2000-01-01T00:00:00.000Z" },
      },
      [module],
      { registryDir: directory },
    );
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("STALE_POLICY: policy pack team-default/1 expired");
  });

  it("fails by name when the lock policy digest is stale", async () => {
    const locked = await signedStack({
      policy: { pack: "team-default/1", mode: "enforce", digest: DIGEST },
    });
    const lock = createLockfile(locked.manifest, [locked.module]);
    const manifest: StackManifest = {
      ...locked.manifest,
      policy: { pack: "team-default/1", mode: "enforce", digest: OTHER_DIGEST },
    };
    const report = await doctorStackStrict(manifest, [locked.module], {
      registryDir: locked.directory,
      lock,
    });
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("STALE_POLICY: lock policy digest");
  });
});

import { describe, expect, it } from "vitest";
import { resolveStack } from "../stack.js";
import { createLockfile } from "../lockfile.js";
import { validateStackManifest } from "../validation.js";
import { availableModules, DIGEST, moduleManifest, OTHER_DIGEST, stackManifest } from "./fixtures.js";

describe("stack resolution and compatibility", () => {
  it("resolves a compatible stack with exact signer and source metadata", () => {
    const result = resolveStack(stackManifest(), availableModules());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.resolved).toHaveLength(2);
    expect(result.resolved[0]).toMatchObject({
      name: "lokahi",
      version: "1.4.0",
      apiVersion: 1,
      artifact: { digest: DIGEST, signatureRef: "release-signing-key" },
      source: { commit: "abc123" },
    });
    expect(result.compatibility.every((entry) => entry.compatible)).toBe(true);
  });

  it("fails closed when a required module is missing", () => {
    const result = resolveStack(stackManifest(), [moduleManifest()]);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("missing module: arniko");
  });

  it("fails closed on an API mismatch", () => {
    const result = resolveStack(stackManifest(), [
      moduleManifest({ apiVersion: 2 }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("API mismatch"))).toBe(true);
  });

  it("fails closed on a version mismatch", () => {
    const result = resolveStack(stackManifest(), [
      moduleManifest({ version: "1.3.9" }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("version mismatch"))).toBe(true);
  });

  it("fails closed when the artifact digest is missing", () => {
    const result = resolveStack(stackManifest(), [
      moduleManifest({ artifact: { digest: "", signatureRef: "release-signing-key" } }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact digest"))).toBe(true);
  });

  it("fails closed when the signer is missing", () => {
    const result = resolveStack(stackManifest(), [
      moduleManifest({ artifact: { digest: DIGEST, signatureRef: "" } }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("signatureRef"))).toBe(true);
  });

  it("fails closed on a desired-state signer mismatch", () => {
    const manifest = stackManifest();
    const pinned = {
      ...manifest,
      modules: {
        ...manifest.modules,
        lokahi: { ...manifest.modules.lokahi, signatureRef: "other-key" },
      },
    };
    const result = resolveStack(pinned, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("signer mismatch"))).toBe(true);
  });

  it("fails closed on a desired-state digest mismatch", () => {
    const manifest = stackManifest();
    const pinned = {
      ...manifest,
      modules: {
        ...manifest.modules,
        lokahi: { ...manifest.modules.lokahi, digest: OTHER_DIGEST },
      },
    };
    const result = resolveStack(pinned, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact digest mismatch"))).toBe(true);
  });

  it("allows an explicitly disabled module without an artifact", () => {
    const manifest = stackManifest();
    const result = resolveStack(
      {
        ...manifest,
        modules: { "decision-model": { version: "none", api: 1 } },
      },
      [],
    );
    expect(result.ok).toBe(true);
    expect(result.resolved[0]).toEqual({
      name: "decision-model",
      version: "none",
      apiVersion: 1,
      artifact: null,
    });
  });

  it("requires the JSON manifest governance sections", () => {
    const manifest = stackManifest() as unknown as Record<string, unknown>;
    delete manifest.policy;
    delete manifest.evidence;
    delete manifest.controlPlane;
    const errors = validateStackManifest(manifest);
    expect(errors.some((error) => error.includes("policy"))).toBe(true);
    expect(errors.some((error) => error.includes("evidence"))).toBe(true);
    expect(errors.some((error) => error.includes("controlPlane"))).toBe(true);
  });

  it("accepts explicitly declared supervised services", () => {
    const manifest = {
      ...stackManifest(),
      services: {
        "control-plane": {
          command: ["node", "packages/control-plane/src/server.ts"],
          health: { type: "http" as const, url: "http://127.0.0.1:4100/api/health" },
          startupTimeoutMs: 5_000,
        },
      },
    };
    expect(validateStackManifest(manifest)).toEqual([]);
    expect(createLockfile(manifest, availableModules()).services).toEqual(manifest.services);
  });

  it("rejects malformed service commands, environments and health checks", () => {
    const errors = validateStackManifest({
      ...stackManifest(),
      services: {
        empty: { command: [] },
        badEnv: { command: ["node"], env: { PORT: 4100 } },
        badHealth: { command: ["node"], health: { type: "http", url: "not-a-url" } },
      },
    });
    expect(errors.some((error) => error.includes("empty.command"))).toBe(true);
    expect(errors.some((error) => error.includes("badEnv.env"))).toBe(true);
    expect(errors.some((error) => error.includes("badHealth.health.url"))).toBe(true);
  });

  it("resolves a semver range to the highest satisfying candidate", () => {
    const manifest = {
      ...stackManifest(),
      modules: {
        lokahi: { version: "^1.3.0", api: 1 },
        arniko: { version: "0.3.0", api: 1 },
      },
    };
    const older = moduleManifest({ version: "1.3.9" });
    const result = resolveStack(manifest, [older, moduleManifest(), ...availableModules().slice(1)]);
    expect(result.ok).toBe(true);
    expect(result.resolved[0]).toMatchObject({ name: "lokahi", version: "1.4.0", requestedVersion: "^1.3.0" });
  });

  it("names the range when no candidate satisfies it", () => {
    const manifest = {
      ...stackManifest(),
      modules: {
        lokahi: { version: "^2.0.0", api: 1 },
        arniko: { version: "0.3.0", api: 1 },
      },
    };
    const result = resolveStack(manifest, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("does not satisfy range ^2.0.0"))).toBe(true);
  });

  it("rejects an invalid version range at manifest validation", () => {
    const manifest = stackManifest();
    const invalid = {
      ...manifest,
      modules: { ...manifest.modules, lokahi: { version: "not-a-range!!", api: 1 } },
    };
    const errors = validateStackManifest(invalid);
    expect(errors.some((error) => error.includes("not a valid semver"))).toBe(true);
  });

  it("refuses unsigned artifacts by name when compatibility.refuseUnsigned is set", () => {
    const manifest = { ...stackManifest(), compatibility: { refuseUnsigned: true } };
    const result = resolveStack(manifest, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors).toContain(
      "REFUSE_UNSIGNED: module lokahi artifact is unsigned but compatibility.refuseUnsigned=true",
    );
    expect(result.errors).toContain(
      "REFUSE_UNSIGNED: module arniko artifact is unsigned but compatibility.refuseUnsigned=true",
    );
  });

  it("allows unsigned artifacts when refuseUnsigned is not set", () => {
    const manifest = { ...stackManifest(), compatibility: { refuseUnsigned: false } };
    expect(resolveStack(manifest, availableModules()).ok).toBe(true);
  });

  it("still rejects a duplicate name+version candidate", () => {
    const result = resolveStack(stackManifest(), [moduleManifest(), moduleManifest(), ...availableModules().slice(1)]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("duplicate available module: lokahi@1.4.0"))).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { createLockfile, verifyLockfile } from "../lockfile.js";
import type { StackLockfile } from "../types.js";
import { LOKAHI_PIN_DIGEST } from "../pin.js";
import { lokahiPinConstraint } from "../presets.js";
import { availableModules, DIGEST, moduleManifest, OTHER_DIGEST, stackManifest } from "./fixtures.js";

const CREATED_AT = "2026-12-08T00:00:00.000Z";

function lock(): StackLockfile {
  return createLockfile(stackManifest(), availableModules(), { createdAt: CREATED_AT });
}

describe("stack lockfile", () => {
  it("records exact version, API, digest, signer and optional source commit", () => {
    const created = lock();
    expect(created.schema).toBe("dirgha.stack-lock/1");
    expect(created.createdAt).toBe(CREATED_AT);
    expect(created.modules[0]).toMatchObject({
      name: "lokahi",
      version: "1.4.0",
      apiVersion: 1,
      artifact: { digest: DIGEST, signatureRef: "release-signing-key" },
      source: { repository: "lokahi", commit: "abc123" },
    });
  });

  it("verifies a compatible lockfile", () => {
    expect(verifyLockfile(lock(), availableModules())).toMatchObject({ ok: true, errors: [] });
  });

  it("refuses a missing module", () => {
    const result = verifyLockfile(lock(), [moduleManifest()]);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("missing module: arniko");
  });

  it("refuses an API mismatch", () => {
    const result = verifyLockfile(lock(), [
      moduleManifest({ apiVersion: 2 }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("API mismatch"))).toBe(true);
  });

  it("refuses a version mismatch", () => {
    const result = verifyLockfile(lock(), [
      moduleManifest({ version: "1.3.9" }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("version mismatch"))).toBe(true);
  });

  it("refuses a substituted artifact digest", () => {
    const result = verifyLockfile(lock(), [
      moduleManifest({ artifact: { digest: OTHER_DIGEST, signatureRef: "release-signing-key" } }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact digest mismatch"))).toBe(true);
  });

  it("refuses a different signer", () => {
    const result = verifyLockfile(lock(), [
      moduleManifest({ artifact: { digest: DIGEST, signatureRef: "other-key" } }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("signature identity mismatch"))).toBe(true);
  });

  it("refuses a substituted artifact path", () => {
    const signed = moduleManifest({
      artifact: { digest: DIGEST, signatureRef: "release-signing-key", path: "lokahi.bin", signature: "A".repeat(86) },
    });
    const created = createLockfile(stackManifest(), [signed, ...availableModules().slice(1)]);
    const result = verifyLockfile(created, [
      { ...signed, artifact: { ...signed.artifact, path: "other.bin" } },
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact path mismatch"))).toBe(true);
  });

  it("refuses a substituted artifact signature", () => {
    const signed = moduleManifest({
      artifact: { digest: DIGEST, signatureRef: "release-signing-key", path: "lokahi.bin", signature: "A".repeat(86) },
    });
    const created = createLockfile(stackManifest(), [signed, ...availableModules().slice(1)]);
    const result = verifyLockfile(created, [
      { ...signed, artifact: { ...signed.artifact, signature: "B".repeat(86) } },
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact signature mismatch"))).toBe(true);
  });

  it("refuses a substituted source commit", () => {
    const result = verifyLockfile(lock(), [
      moduleManifest({ source: { repository: "lokahi", commit: "999999" } }),
      ...availableModules().slice(1),
    ]);
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("source commit mismatch"))).toBe(true);
  });

  it("refuses a lockfile with no digest", () => {
    const created = lock() as unknown as { modules: Array<Record<string, unknown>> };
    created.modules[0].artifact = { signatureRef: "release-signing-key" };
    const result = verifyLockfile(created as unknown as StackLockfile, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact.digest"))).toBe(true);
  });

  it("refuses a lockfile with no signer", () => {
    const created = lock() as unknown as { modules: Array<Record<string, unknown>> };
    created.modules[0].artifact = { digest: DIGEST };
    const result = verifyLockfile(created as unknown as StackLockfile, availableModules());
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact.signatureRef"))).toBe(true);
  });

  it("cannot create a lock from an invalid stack", () => {
    expect(() => createLockfile(stackManifest(), [])).toThrow(/cannot lock invalid stack/);
  });

  it("locks the exact resolved version when the manifest uses a range", () => {
    const manifest = {
      ...stackManifest(),
      modules: {
        lokahi: { version: "^1.3.0", api: 1 },
        arniko: { version: "0.3.0", api: 1 },
      },
    };
    const registry = [moduleManifest({ version: "1.3.9" }), moduleManifest(), ...availableModules().slice(1)];
    const created = createLockfile(manifest, registry, { createdAt: CREATED_AT });
    expect(created.modules[0]).toMatchObject({ name: "lokahi", version: "1.4.0", requestedVersion: "^1.3.0" });
    expect(verifyLockfile(created, registry)).toMatchObject({ ok: true, errors: [] });
  });

  it("refuses an unsigned lock by name when compatibility.refuseUnsigned is set", () => {
    const manifest = { ...stackManifest(), compatibility: { refuseUnsigned: true } };
    const signed = availableModules().map((module) => ({
      ...module,
      artifact: { ...module.artifact, signature: "A".repeat(86) },
    }));
    const created = createLockfile(manifest, signed, { createdAt: CREATED_AT });
    expect(created.compatibility).toEqual({ refuseUnsigned: true });
    const result = verifyLockfile(created, signed);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain(
      "REFUSE_UNSIGNED: stack lock is unsigned but compatibility.refuseUnsigned=true",
    );
  });

  it("pins the L3 Lokahi artifact digest and source commit from the manifest", () => {
    const constraint = lokahiPinConstraint();
    expect(constraint.version).toBe("1.3.3");
    expect(constraint.digest).toBe(
      "sha256:6e8a265681c250862fad09b349a2ac3056fad74908d1cc79ff4e57f27a4ca14a",
    );
    expect(LOKAHI_PIN_DIGEST).toBe(constraint.digest);
    const manifest = {
      ...stackManifest(),
      modules: {
        lokahi: constraint,
        arniko: { version: "none" as const, api: 1 },
      },
    };
    const pinned = moduleManifest({
      version: "1.3.3",
      artifact: { digest: LOKAHI_PIN_DIGEST, signatureRef: "release-signing-key" },
      source: { repository: "lokahi", commit: "355ff48a8ed10c81068d2da18bdc523b33aa16d5" },
    });
    const created = createLockfile(manifest, [pinned], { createdAt: CREATED_AT });
    expect(created.modules[0].artifact?.digest).toBe(LOKAHI_PIN_DIGEST);
    expect(verifyLockfile(created, [pinned])).toMatchObject({ ok: true, errors: [] });
  });
});

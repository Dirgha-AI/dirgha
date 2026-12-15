import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLockfile, verifyLockfile } from "../lockfile.js";
import { signLockfile, verifyLockfileSignature } from "../signing.js";
import type { StackLockfile } from "../types.js";
import { availableModules, stackManifest } from "./fixtures.js";

const CREATED_AT = "2026-12-08T00:00:00.000Z";

function keys(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function unsignedLock(): StackLockfile {
  return createLockfile(stackManifest(), availableModules(), { createdAt: CREATED_AT });
}

function signedLock(): { lock: StackLockfile; publicPem: string; privatePem: string } {
  const { privatePem, publicPem } = keys();
  return { lock: signLockfile(unsignedLock(), privatePem, "release-2026-12"), publicPem, privatePem };
}

describe("stack lock signing", () => {
  it("verifies a signed lock against its own key", () => {
    const { lock, publicPem } = signedLock();
    expect(lock.signature).toMatchObject({ alg: "Ed25519", kid: "release-2026-12" });
    expect(verifyLockfileSignature(lock, publicPem)).toEqual({ ok: true, errors: [] });
  });

  it("breaks the signature when any locked module changes", () => {
    const { lock, publicPem } = signedLock();
    const tampered = {
      ...lock,
      modules: lock.modules.map((module) => ({ ...module, version: "9.9.9" })),
    };
    const result = verifyLockfileSignature(tampered, publicPem);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("does not match");
  });

  it("breaks the signature when a module is added", () => {
    const { lock, publicPem } = signedLock();
    const tampered = {
      ...lock,
      modules: [...lock.modules, { ...lock.modules[0], name: "intruder" }],
    };
    expect(verifyLockfileSignature(tampered, publicPem).ok).toBe(false);
  });

  it("refuses a different key", () => {
    const { lock } = signedLock();
    expect(verifyLockfileSignature(lock, keys().publicPem).ok).toBe(false);
  });

  it("refuses an algorithm downgrade", () => {
    const { lock, publicPem } = signedLock();
    const downgraded = { ...lock, signature: { ...lock.signature!, alg: "HS256" as "Ed25519" } };
    const result = verifyLockfileSignature(downgraded, publicPem);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("refusing signature algorithm");
  });

  it("refuses a signature from another domain", () => {
    const { lock, publicPem } = signedLock();
    const foreign = {
      ...lock,
      signature: { ...lock.signature!, domain: "dirgha.decision-receipt/1" },
    };
    const result = verifyLockfileSignature(foreign, publicPem);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("domain mismatch");
  });

  it("refuses an unsigned lock when the stack requires a signature", () => {
    const { publicPem } = keys();
    const result = verifyLockfile(unsignedLock(), availableModules(), {
      publicKeyPem: publicPem,
      requireSignature: true,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("unsigned");
  });

  it("keeps the old behaviour when no signature is required", () => {
    expect(verifyLockfile(unsignedLock(), availableModules())).toMatchObject({ ok: true, errors: [] });
  });

  it("verifies a signed lock through verifyLockfile with a pinned key", () => {
    const { lock, publicPem } = signedLock();
    const result = verifyLockfile(lock, availableModules(), {
      publicKeyPem: publicPem,
      requireSignature: true,
    });
    expect(result).toMatchObject({ ok: true, errors: [] });
  });

  it("still fails registry substitution even with a valid signature", () => {
    const { lock, publicPem } = signedLock();
    const substituted = availableModules().map((module) => ({
      ...module,
      artifact: { ...module.artifact, digest: "sha256:deadbeefdeadbeefdeadbeefdeadbeef" },
    }));
    const result = verifyLockfile(lock, substituted, { publicKeyPem: publicPem });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("artifact digest mismatch");
  });
});

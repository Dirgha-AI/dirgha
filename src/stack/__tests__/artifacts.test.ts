/**
 * Offline cryptographic artifact verification tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLockfile } from "../lockfile.js";
import {
  loadArtifactKeyring,
  signStackArtifact,
  verifyArtifactContents,
  verifyStackArtifacts,
} from "../artifacts.js";
import { stackManifest } from "./fixtures.js";
import type { StackModuleManifest } from "../types.js";

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-stack-artifacts-"));
  directories.push(directory);
  return directory;
}

function keypair(): { publicPem: string; privatePem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function moduleFor(bytes: Buffer, privatePem: string, path = "module.bin"): StackModuleManifest {
  return {
    name: "lokahi",
    version: "1.4.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate"],
    artifact: { ...signStackArtifact(bytes, privatePem, "release-key"), path },
    source: { repository: "lokahi", commit: "abc123" },
  };
}

function lockFor(module: StackModuleManifest) {
  return createLockfile({
    ...stackManifest(),
    modules: { lokahi: { version: "1.4.0", api: 1 } },
  }, [module]);
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  })));
});

describe("stack artifact signatures", () => {
  it("verifies exact bytes against the locked digest and Ed25519 signature", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("signed module artifact\n");
    const keys = keypair();
    await writeFile(join(directory, "module.bin"), bytes);
    const module = moduleFor(bytes, keys.privatePem);
    const result = await verifyStackArtifacts(lockFor(module), [module], {
      registryDir: directory,
      keys: { "release-key": keys.publicPem },
    });
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      verified: [{ name: "lokahi", digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }],
    });
  });

  it("fails closed when artifact bytes are tampered with", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("original");
    const keys = keypair();
    await writeFile(join(directory, "module.bin"), Buffer.from("tampered"));
    const module = moduleFor(bytes, keys.privatePem);
    const result = await verifyStackArtifacts(lockFor(module), [module], {
      registryDir: directory,
      keys: { "release-key": keys.publicPem },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("digest mismatch"))).toBe(true);
    expect(result.errors.some((error) => error.includes("signature verification failed"))).toBe(true);
  });

  it("fails closed under a wrong trusted key", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("artifact");
    const signer = keypair();
    const wrong = keypair();
    await writeFile(join(directory, "module.bin"), bytes);
    const module = moduleFor(bytes, signer.privatePem);
    const result = await verifyStackArtifacts(lockFor(module), [module], {
      registryDir: directory,
      keys: { "release-key": wrong.publicPem },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("signature verification failed"))).toBe(true);
  });

  it("requires both artifact path and signature", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("artifact");
    const keys = keypair();
    await writeFile(join(directory, "module.bin"), bytes);
    const module = moduleFor(bytes, keys.privatePem);
    const unsigned = { ...module, artifact: { ...module.artifact, signature: undefined } };
    const result = await verifyStackArtifacts(lockFor(unsigned), [unsigned], {
      registryDir: directory,
      keys: { "release-key": keys.publicPem },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("artifact.path and artifact.signature"))).toBe(true);
  });

  it("rejects artifact paths that escape the registry directory", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("artifact");
    const keys = keypair();
    const module = moduleFor(bytes, keys.privatePem, "../outside.bin");
    const result = await verifyStackArtifacts(lockFor(module), [module], {
      registryDir: directory,
      keys: { "release-key": keys.publicPem },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("escapes the registry directory"))).toBe(true);
  });

  it("recomputes content digests from bytes without trusted keys", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("content-addressed artifact\n");
    const keys = keypair();
    await writeFile(join(directory, "module.bin"), bytes);
    const module = moduleFor(bytes, keys.privatePem);
    const result = await verifyArtifactContents(lockFor(module).modules, [module], {
      registryDir: directory,
    });
    expect(result).toMatchObject({
      ok: true,
      errors: [],
      verified: [{ name: "lokahi", digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }],
    });
  });

  it("names the module when one artifact byte is mutated", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("content-addressed artifact\n");
    const keys = keypair();
    const mutated = Buffer.from(bytes);
    mutated[0] = mutated[0]! ^ 0xff;
    await writeFile(join(directory, "module.bin"), mutated);
    const module = moduleFor(bytes, keys.privatePem);
    const result = await verifyArtifactContents(lockFor(module).modules, [module], {
      registryDir: directory,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("module lokahi artifact content digest mismatch");
  });

  it("refuses an unsigned artifact by name when refuseUnsigned is set", async () => {
    const directory = await tempDir();
    const bytes = Buffer.from("artifact");
    const keys = keypair();
    await writeFile(join(directory, "module.bin"), bytes);
    const module = moduleFor(bytes, keys.privatePem);
    const unsigned = { ...module, artifact: { ...module.artifact, signature: undefined } };
    const result = await verifyStackArtifacts(lockFor(unsigned), [unsigned], {
      registryDir: directory,
      keys: { "release-key": keys.publicPem },
      refuseUnsigned: true,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toContain(
      "REFUSE_UNSIGNED: module lokahi artifact is unsigned but compatibility.refuseUnsigned=true",
    );
  });

  it("loads keyrings with relative key files and inline PEM values", async () => {
    const directory = await tempDir();
    const keys = keypair();
    await writeFile(join(directory, "public.pem"), keys.publicPem);
    await writeFile(join(directory, "keyring.json"), JSON.stringify({
      "file-key": "public.pem",
      "inline-key": keys.publicPem,
    }));
    const keyring = await loadArtifactKeyring(join(directory, "keyring.json"));
    expect(keyring["file-key"]).toBe(await readFile(join(directory, "public.pem"), "utf8"));
    expect(keyring["inline-key"]).toBe(keys.publicPem);
  });
});

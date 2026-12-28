/**
 * Stranger-path regression (G1/G2 blocking finding, 10 Dec 2026): the solo
 * profile must resolve, verify, and stop cleanly from a bare directory with
 * no fixture manifest/registry in cwd — using only the profiles shipped
 * inside the package.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { verify as cryptoVerify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadModuleManifests,
  loadStackManifest,
  shippedModulesFile,
  shippedProfileFile,
  SHIPPED_ARTIFACT_KEYRING,
  SHIPPED_PROFILES_DIR,
  SHIPPED_RELEASE_PUBLIC_KEY,
} from "../io.js";
import { resolveStack } from "../stack.js";
import { createLockfile } from "../lockfile.js";
import { loadArtifactKey, loadArtifactKeyring, verifyStackArtifacts } from "../artifacts.js";
import { stopStackServices } from "../supervisor.js";
import { LOKAHI_PIN_DIGEST } from "../pin.js";
import { buildArnikoArtifactBytes } from "../../modules/arniko/artifact.js";

describe("shipped solo profile (stranger path)", () => {
  it("ships a solo manifest and module registry inside the package", async () => {
    const manifestPath = await shippedProfileFile("solo");
    const modulesPath = await shippedModulesFile();
    expect(manifestPath).toBeTruthy();
    expect(modulesPath).toBeTruthy();

    const manifest = await loadStackManifest(manifestPath as string);
    expect(manifest.profile).toBe("developer");
    const modules = await loadModuleManifests(modulesPath as string);
    const lokahi = modules.find((m) => m.name === "lokahi");
    expect(lokahi?.version).toBe("1.3.3");
    expect(lokahi?.artifact.digest).toBe(LOKAHI_PIN_DIGEST);
    expect(lokahi?.artifact.path).toBeTruthy();
    expect(lokahi?.artifact.signature).toBeTruthy();
  });

  it("resolves the shipped solo manifest against the shipped registry", async () => {
    const manifest = await loadStackManifest((await shippedProfileFile("solo")) as string);
    const modules = await loadModuleManifests((await shippedModulesFile()) as string);
    const resolution = resolveStack(manifest, modules);
    expect(resolution.ok).toBe(true);
    expect(resolution.errors).toEqual([]);
    expect(resolution.resolved.find((m) => m.name === "lokahi")?.version).toBe("1.3.3");
  });

  it("verifies the shipped lokahi artifact content+signature with the shipped public key", async () => {
    const manifest = await loadStackManifest((await shippedProfileFile("solo")) as string);
    const modules = await loadModuleManifests((await shippedModulesFile()) as string);
    const lock = createLockfile(manifest, modules);
    const refs = new Set(
      lock.modules
        .map((m) => (m.artifact?.signature ? m.artifact.signatureRef : undefined))
        .filter(Boolean),
    );
    expect(refs.size).toBe(1);
    const ref = refs.values().next().value as string;
    const keys = { [ref]: await loadArtifactKey(SHIPPED_RELEASE_PUBLIC_KEY) };
    const result = await verifyStackArtifacts(lock, modules, {
      registryDir: SHIPPED_PROFILES_DIR,
      keys,
      refuseUnsigned: true,
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.verified.map((v) => v.name)).toContain("lokahi");
  });

  it("pins every signed module's key in the shipped keyring and verifies the arniko release signature", async () => {
    const modules = await loadModuleManifests((await shippedModulesFile()) as string);
    const keyring = await loadArtifactKeyring(SHIPPED_ARTIFACT_KEYRING);
    for (const module of modules) {
      if (!module.artifact.signature) continue;
      expect(keyring[module.artifact.signatureRef]).toBeTruthy();
    }
    const arniko = modules.find((m) => m.name === "arniko");
    expect(arniko?.artifact.signatureRef).toBe("arniko-release-2026-12");
    expect(arniko?.artifact.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(
      cryptoVerify(
        null,
        buildArnikoArtifactBytes(),
        keyring["arniko-release-2026-12"] as string,
        Buffer.from(arniko?.artifact.signature as string, "base64url"),
      ),
    ).toBe(true);
  });

  it("stopStackServices is a clean no-op when no state file exists", async () => {
    const directory = await mkdtemp(join(tmpdir(), "dirgha-stack-down-"));
    try {
      const state = await stopStackServices(join(directory, ".dirgha", "stack-services.json"));
      expect(state.services).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

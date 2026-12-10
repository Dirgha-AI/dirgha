import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand } from "../index.js";
import { stackSubcommand } from "../stack.js";
import { availableModules, DIGEST, OTHER_DIGEST, stackManifest } from "../../../stack/__tests__/fixtures.js";
import type { StackLockfile, StackManifest, StackModuleManifest } from "../../../stack/types.js";
import { stackServicesStatePath, stopStackServices } from "../../../stack/supervisor.js";
import {
  readStackReleaseState,
  stackLockPath,
  stackPreviousLockPath,
} from "../../../stack/release.js";
import { signStackArtifact } from "../../../stack/artifacts.js";
import { verifyLockfileSignature } from "../../../stack/signing.js";

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    get stdout() {
      return out.join("");
    },
    get stderr() {
      return err.join("");
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

describe("dirgha stack CLI", () => {
  let directory: string;
  let manifestPath: string;
  let modulesPath: string;
  let lockPath: string;
  let publicKeyPath: string;
  let privateKeyPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dirgha-stack-cli-"));
    manifestPath = join(directory, "dirgha.stack.json");
    modulesPath = join(directory, "modules.json");
    lockPath = join(directory, "dirgha.stack.lock");
    publicKeyPath = join(directory, "public.pem");
    privateKeyPath = join(directory, "private.pem");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await writeFile(publicKeyPath, publicPem, "utf8");
    await writeFile(privateKeyPath, privatePem, "utf8");
    const modules = availableModules().map((module) => {
      const bytes = Buffer.from(`${module.name} artifact\n`);
      return {
        ...module,
        artifact: {
          ...module.artifact,
          ...signStackArtifact(bytes, privatePem, "release-signing-key"),
          path: `${module.name}.bin`,
        },
      };
    });
    await Promise.all(modules.map((module) => writeFile(
      join(directory, `${module.name}.bin`),
      `${module.name} artifact\n`,
      "utf8",
    )));
    await writeFile(manifestPath, JSON.stringify(stackManifest()), "utf8");
    await writeFile(modulesPath, JSON.stringify(modules), "utf8");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await stopStackServices(stackServicesStatePath(directory));
    } catch {
      // No lifecycle state, or a test deliberately left malformed state.
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function manifestWithProbe(): StackManifest {
    return {
      ...stackManifest(),
      services: {
        probe: {
          command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          shutdownTimeoutMs: 1_000,
        },
      },
    };
  }

  async function upgradeCandidate(options: { brokenService?: boolean; tamper?: boolean } = {}): Promise<{
    manifestPath: string;
    modulesPath: string;
  }> {
    const modules = JSON.parse(await readFile(modulesPath, "utf8")) as StackModuleManifest[];
    const privatePem = await readFile(privateKeyPath, "utf8");
    const bytes = Buffer.from("lokahi artifact 1.5.0\n");
    await writeFile(join(directory, "lokahi-v2.bin"), options.tamper ? "tampered" : bytes);
    const upgraded = modules.map((module) => module.name === "lokahi"
      ? {
          ...module,
          version: "1.5.0",
          artifact: {
            ...module.artifact,
            ...signStackArtifact(bytes, privatePem, "release-signing-key"),
            path: "lokahi-v2.bin",
          },
        }
      : module);
    const candidateModulesPath = join(directory, "modules-v2.json");
    const candidateManifestPath = join(directory, "dirgha-v2.stack.json");
    const manifest = manifestWithProbe() as unknown as {
      modules: Record<string, { version: string }>;
      services: Record<string, { command: string[] }>;
    };
    manifest.modules.lokahi!.version = "1.5.0";
    if (options.brokenService) manifest.services.probe!.command = ["dirgha-missing-command-2026-12-08"];
    await writeFile(candidateModulesPath, JSON.stringify(upgraded), "utf8");
    await writeFile(candidateManifestPath, JSON.stringify(manifest), "utf8");
    return { manifestPath: candidateManifestPath, modulesPath: candidateModulesPath };
  }

  async function readLock(path: string): Promise<StackLockfile> {
    return JSON.parse(await readFile(path, "utf8")) as StackLockfile;
  }

  async function startProbeStack(): Promise<void> {
    await writeFile(manifestPath, JSON.stringify(manifestWithProbe()), "utf8");
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "up", manifestPath, modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
  }

  it("is registered in the existing subcommand registry", async () => {
    expect(await findSubcommand("stack")).toBe(stackSubcommand);
    expect(stackSubcommand.name).toBe("stack");
  });

  it("prints help without requiring files", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["--help"], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
    expect(output.stdout).toContain("resolve <manifest.json> <modules.json>");
    expect(output.stdout).toContain("supported YAML subset");
    expect(output.stdout).toContain("sign-artifact");
    expect(output.stdout).toContain("upgrade <manifest.json>");
    expect(output.stdout).toContain("rollback [--key");
  });

  it("resolves, writes and verifies a lockfile in one command each", async () => {
    const resolved = captureOutput();
    const resolveCode = await stackSubcommand.run(
      ["resolve", manifestPath, modulesPath, "--out", lockPath],
      { cwd: directory },
    );
    resolved.restore();
    expect(resolveCode).toBe(0);
    const lock = JSON.parse(resolved.stdout) as StackLockfile;
    expect(lock.modules[0].artifact.signatureRef).toBe("release-signing-key");
    expect(JSON.parse(await readFile(lockPath, "utf8"))).toEqual(lock);

    const verified = captureOutput();
    const verifyCode = await stackSubcommand.run([
      "verify", lockPath, modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    verified.restore();
    expect(verifyCode).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true, errors: [] });
  });

  it("keeps disabled-only stacks keyless", async () => {
    await writeFile(manifestPath, JSON.stringify({
      ...stackManifest(),
      modules: {
        lokahi: { version: "none", api: 1 },
        arniko: { version: "none", api: 1 },
      },
    }), "utf8");
    await writeFile(modulesPath, "[]", "utf8");
    const resolved = captureOutput();
    const resolveCode = await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], {
      cwd: directory,
    });
    resolved.restore();
    expect(resolveCode).toBe(0);

    const output = captureOutput();
    const code = await stackSubcommand.run(["verify", lockPath, modulesPath], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, artifacts: { ok: true, verified: [] } });
  });

  it("verifies artifacts through a signer keyring", async () => {
    const keyringPath = join(directory, "keyring.json");
    await writeFile(keyringPath, JSON.stringify({ "release-signing-key": "public.pem" }), "utf8");
    const resolved = captureOutput();
    await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], { cwd: directory });
    resolved.restore();

    const output = captureOutput();
    const code = await stackSubcommand.run(["verify", lockPath, modulesPath, "--keys", keyringPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, artifacts: { ok: true } });
  });

  it("requires a trusted key before verifying active artifacts", async () => {
    const resolved = captureOutput();
    await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], { cwd: directory });
    resolved.restore();

    const output = captureOutput();
    const code = await stackSubcommand.run(["verify", lockPath, modulesPath], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("artifact verification requires --key");
  });

  it("refuses to start services before artifact verification", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", manifestPath, modulesPath], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("before services start");
    await expect(readFile(stackServicesStatePath(directory), "utf8")).rejects.toThrow();
  });

  it("refuses to start services when an artifact fails verification", async () => {
    await writeFile(join(directory, "lokahi.bin"), "tampered", "utf8");
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "up", manifestPath, modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, artifacts: { ok: false } });
    await expect(readFile(stackServicesStatePath(directory), "utf8")).rejects.toThrow();
  });

  it("signs exact artifact bytes and emits registry metadata", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "sign-artifact", join(directory, "lokahi.bin"),
      "--key", privateKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
    const metadata = JSON.parse(output.stdout) as { digest: string; signatureRef: string; signature: string };
    const modules = JSON.parse(await readFile(modulesPath, "utf8")) as Array<{
      name: string;
      artifact: { digest: string; signatureRef: string; signature: string };
    }>;
    const artifact = modules.find((module) => module.name === "lokahi")!.artifact;
    expect(metadata).toEqual({
      digest: artifact.digest,
      signatureRef: artifact.signatureRef,
      signature: artifact.signature,
    });
  });

  it("rejects tampered artifact bytes during verify", async () => {
    const resolved = captureOutput();
    await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], { cwd: directory });
    resolved.restore();
    await writeFile(join(directory, "lokahi.bin"), "tampered", "utf8");

    const output = captureOutput();
    const code = await stackSubcommand.run([
      "verify", lockPath, modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    const result = JSON.parse(output.stdout) as { artifacts: { ok: boolean; errors: string[] } };
    expect(result.artifacts.ok).toBe(false);
    expect(result.artifacts.errors.some((error) => error.includes("digest mismatch"))).toBe(true);
  });

  it("doctor reports compatibility and health metadata", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["doctor", manifestPath, modulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    const report = JSON.parse(output.stdout) as {
      ok: boolean;
      lifecycle: string;
      compatibility: unknown[];
      health: unknown[];
    };
    expect(report.ok).toBe(true);
    expect(report.lifecycle).toBe("not-started");
    expect(report.compatibility).toHaveLength(2);
    expect(report.health).toHaveLength(2);
  });

  it("up --dry-run prints the resolved plan", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", "--dry-run", manifestPath, modulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    const plan = JSON.parse(output.stdout) as { ok: boolean; dryRun: boolean; modules: unknown[] };
    expect(plan).toMatchObject({ ok: true, dryRun: true });
    expect(plan.modules).toHaveLength(2);
  });

  it("loads YAML manifests and YAML module registries", async () => {
    const yamlManifestPath = join(directory, "dirgha.stack.yaml");
    const yamlModulesPath = join(directory, "modules.yaml");
    await writeFile(yamlManifestPath, `
stack: dirgha/1
profile: team
modules:
  lokahi:
    version: 1.4.0
    api: 1
  arniko:
    version: 0.3.0
    api: 1
policy:
  pack: team-default/1
  mode: enforce
evidence:
  receipt: dirgha.decision-receipt/1
  export: scitt+jsonl
controlPlane:
  enabled: true
  requiredForEnforcement: false
`, "utf8");
    await writeFile(yamlModulesPath, `
- name: lokahi
  version: 1.4.0
  apiVersion: 1
  artifact:
    digest: ${DIGEST}
    signatureRef: release-signing-key
  source:
    repository: lokahi
    commit: abc123
- name: arniko
  version: 0.3.0
  apiVersion: 1
  artifact:
    digest: ${OTHER_DIGEST}
    signatureRef: release-signing-key
  source:
    repository: arniko
    commit: def456
`, "utf8");

    const output = captureOutput();
    const code = await stackSubcommand.run(["doctor", yamlManifestPath, yamlModulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: true, lifecycle: "not-started" });
  });

  it("dry-run lists service commands without printing environment values", async () => {
    await writeFile(manifestPath, JSON.stringify({
      ...stackManifest(),
      services: {
        probe: {
          command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          env: { DIRGHA_TEST_SECRET: "redact-me" },
        },
      },
    }), "utf8");
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", "--dry-run", manifestPath, modulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    expect(output.stdout).toContain("setInterval");
    expect(output.stdout).toContain("DIRGHA_TEST_SECRET");
    expect(output.stdout).not.toContain("redact-me");
  });

  it("up without --dry-run records an empty service state when no services are declared", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", manifestPath, modulesPath, "--key", publicKeyPath, "--key-id", "release-signing-key"], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toMatchObject({
      ok: true,
      dryRun: false,
      state: { schema: "dirgha.stack-services/1", services: [] },
    });
  });

  it("up, status and down run a declared service through the CLI", async () => {
    await writeFile(manifestPath, JSON.stringify({
      ...stackManifest(),
      services: {
        probe: {
          command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
          shutdownTimeoutMs: 1_000,
        },
      },
    }), "utf8");

    const up = captureOutput();
    const upCode = await stackSubcommand.run(["up", manifestPath, modulesPath, "--key", publicKeyPath, "--key-id", "release-signing-key"], { cwd: directory });
    up.restore();
    expect(upCode).toBe(0);
    expect(JSON.parse(up.stdout)).toMatchObject({
      ok: true,
      state: { services: [{ name: "probe" }] },
    });

    const status = captureOutput();
    const statusCode = await stackSubcommand.run(["status"], { cwd: directory });
    status.restore();
    expect(statusCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      running: true,
      services: [{ name: "probe", running: true, health: "unknown" }],
    });

    const down = captureOutput();
    const downCode = await stackSubcommand.run(["down"], { cwd: directory });
    down.restore();
    expect(downCode).toBe(0);
    expect(JSON.parse(down.stdout).ok).toBe(true);
  }, 15_000);

  it("upgrades to a verified release and rolls back to the previous lock", async () => {
    await startProbeStack();
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });
    expect(await readStackReleaseState(directory)).toMatchObject({
      schema: "dirgha.stack-release/1",
      previous: null,
    });
    const candidate = await upgradeCandidate();

    const upgraded = captureOutput();
    const upgradeCode = await stackSubcommand.run([
      "upgrade", candidate.manifestPath, candidate.modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    upgraded.restore();
    expect(upgradeCode).toBe(0);
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.5.0",
    });
    expect((await readLock(stackPreviousLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });

    const rolledBack = captureOutput();
    const rollbackCode = await stackSubcommand.run([
      "rollback", "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    rolledBack.restore();
    expect(rollbackCode).toBe(0);
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });
    const status = captureOutput();
    expect(await stackSubcommand.run(["status"], { cwd: directory })).toBe(0);
    status.restore();
    expect(JSON.parse(status.stdout).running).toBe(true);
  }, 30_000);

  it("does not stop the current release when upgrade artifact verification fails", async () => {
    await startProbeStack();
    const candidate = await upgradeCandidate({ tamper: true });
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "upgrade", candidate.manifestPath, candidate.modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(JSON.parse(output.stdout)).toMatchObject({ ok: false, artifacts: { ok: false } });
    const status = captureOutput();
    expect(await stackSubcommand.run(["status"], { cwd: directory })).toBe(0);
    status.restore();
    expect(JSON.parse(status.stdout).running).toBe(true);
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });
  }, 30_000);

  it("restores the previous release when upgraded services fail to start", async () => {
    await startProbeStack();
    const candidate = await upgradeCandidate({ brokenService: true });
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "upgrade", candidate.manifestPath, candidate.modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("stack upgrade failed");
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });
    const status = captureOutput();
    expect(await stackSubcommand.run(["status"], { cwd: directory })).toBe(0);
    status.restore();
    expect(JSON.parse(status.stdout).running).toBe(true);
  }, 30_000);

  it("requires upgrade instead of overwriting an initialized release", async () => {
    await startProbeStack();
    const candidate = await upgradeCandidate();
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "up", candidate.manifestPath, candidate.modulesPath,
      "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("use dirgha stack upgrade");
  });

  it("refuses rollback when no previous release exists", async () => {
    await startProbeStack();
    const output = captureOutput();
    const code = await stackSubcommand.run([
      "rollback", "--key", publicKeyPath, "--key-id", "release-signing-key",
    ], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("no previous stack release");
  });

  it("down removes the recorded service state and status reports stopped", async () => {
    const up = captureOutput();
    await stackSubcommand.run(["up", manifestPath, modulesPath, "--key", publicKeyPath, "--key-id", "release-signing-key"], { cwd: directory });
    up.restore();

    const status = captureOutput();
    const statusCode = await stackSubcommand.run(["status"], { cwd: directory });
    status.restore();
    expect(statusCode).toBe(1);
    expect(JSON.parse(status.stdout)).toEqual({ running: false, services: [] });

    const down = captureOutput();
    const downCode = await stackSubcommand.run(["down"], { cwd: directory });
    down.restore();
    expect(downCode).toBe(0);
    expect(JSON.parse(down.stdout).ok).toBe(true);
  });

  it("returns non-zero for a missing module", async () => {
    await writeFile(modulesPath, JSON.stringify([]), "utf8");
    const output = captureOutput();
    const code = await stackSubcommand.run(["doctor", manifestPath, modulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(1);
    expect(JSON.parse(output.stdout).errors).toContain("missing module: lokahi");
  });

  it("returns non-zero for a signer mismatch during verify", async () => {
    const resolved = captureOutput();
    await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], {
      cwd: directory,
    });
    resolved.restore();

    const changed = availableModules();
    changed[0] = {
      ...changed[0],
      artifact: { ...changed[0].artifact, signatureRef: "other-key" },
    };
    await writeFile(modulesPath, JSON.stringify(changed), "utf8");

    const verified = captureOutput();
    const code = await stackSubcommand.run(["verify", lockPath, modulesPath], {
      cwd: directory,
    });
    verified.restore();
    expect(code).toBe(1);
    expect(JSON.parse(verified.stdout).errors).toContain("signature identity mismatch for lokahi");
  });

  it("doctor --strict passes on a good stack and fails by name on mutated bytes", async () => {
    const good = captureOutput();
    const goodCode = await stackSubcommand.run(["doctor", "--strict", manifestPath, modulesPath], {
      cwd: directory,
    });
    good.restore();
    expect(goodCode).toBe(0);
    expect(good.stdout).toContain("stack.content:lokahi");

    await writeFile(join(directory, "lokahi.bin"), "tampered", "utf8");
    const bad = captureOutput();
    const badCode = await stackSubcommand.run(["doctor", "--strict", manifestPath, modulesPath], {
      cwd: directory,
    });
    bad.restore();
    expect(badCode).toBe(1);
    expect(bad.stdout).toContain("lokahi");
    expect(bad.stdout).toContain("digest mismatch");
  });

  it("refuses to start unsigned-keyless stacks by name when refuseUnsigned is set", async () => {
    await writeFile(manifestPath, JSON.stringify({
      ...stackManifest(),
      compatibility: { refuseUnsigned: true },
    }), "utf8");
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", manifestPath, modulesPath], { cwd: directory });
    output.restore();
    expect(code).toBe(1);
    expect(output.stderr).toContain("REFUSE_UNSIGNED");
    await expect(readFile(stackServicesStatePath(directory), "utf8")).rejects.toThrow();
  });

  it("discovers dirgha.stack.json and modules.json without positional arguments", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["resolve"], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout).modules).toHaveLength(2);
  });

  it("accepts --profile solo for a solo manifest and refuses a mismatched profile", async () => {
    await writeFile(manifestPath, JSON.stringify({ ...stackManifest(), profile: "solo" }), "utf8");
    const solo = captureOutput();
    const soloCode = await stackSubcommand.run(
      ["up", "--dry-run", "--profile", "solo", manifestPath, modulesPath],
      { cwd: directory },
    );
    solo.restore();
    expect(soloCode).toBe(0);

    await writeFile(manifestPath, JSON.stringify(stackManifest()), "utf8");
    const mismatch = captureOutput();
    const mismatchCode = await stackSubcommand.run(
      ["up", "--dry-run", "--profile", "solo", manifestPath, modulesPath],
      { cwd: directory },
    );
    mismatch.restore();
    expect(mismatchCode).toBe(1);
    expect(mismatch.stderr).toContain("profile mismatch");
  });

  it("signs a lockfile that verifies against the pinned public key", async () => {
    const resolved = captureOutput();
    await stackSubcommand.run(["resolve", manifestPath, modulesPath, "--out", lockPath], { cwd: directory });
    resolved.restore();
    const signedPath = join(directory, "signed.lock.json");
    const output = captureOutput();
    const code = await stackSubcommand.run(
      ["sign-lock", lockPath, "--key", privateKeyPath, "--key-id", "release-signing-key", "--out", signedPath],
      { cwd: directory },
    );
    output.restore();
    expect(code).toBe(0);
    const signed = JSON.parse(await readFile(signedPath, "utf8")) as StackLockfile;
    expect(verifyLockfileSignature(signed, await readFile(publicKeyPath, "utf8"))).toEqual({ ok: true, errors: [] });
  });
});

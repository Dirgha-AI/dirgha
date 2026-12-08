import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand, stackSubcommand } from "../index.js";
import { availableModules, DIGEST, OTHER_DIGEST, stackManifest } from "../../../stack/__tests__/fixtures.js";
import type { StackLockfile } from "../../../stack/types.js";
import { stackServicesStatePath, stopStackServices } from "../../../stack/supervisor.js";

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

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dirgha-stack-cli-"));
    manifestPath = join(directory, "dirgha.stack.json");
    modulesPath = join(directory, "modules.json");
    lockPath = join(directory, "dirgha.stack.lock");
    await writeFile(manifestPath, JSON.stringify(stackManifest()), "utf8");
    await writeFile(modulesPath, JSON.stringify(availableModules()), "utf8");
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

  it("is registered in the existing subcommand registry", () => {
    expect(findSubcommand("stack")).toBe(stackSubcommand);
    expect(stackSubcommand.name).toBe("stack");
  });

  it("prints help without requiring files", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["--help"], { cwd: directory });
    output.restore();
    expect(code).toBe(0);
    expect(output.stdout).toContain("resolve <manifest.json> <modules.json>");
    expect(output.stdout).toContain("supported YAML subset");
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
    const verifyCode = await stackSubcommand.run(["verify", lockPath, modulesPath], {
      cwd: directory,
    });
    verified.restore();
    expect(verifyCode).toBe(0);
    expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true, errors: [] });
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
    const code = await stackSubcommand.run(["up", manifestPath, modulesPath], {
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
    const upCode = await stackSubcommand.run(["up", manifestPath, modulesPath], { cwd: directory });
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

  it("down removes the recorded service state and status reports stopped", async () => {
    const up = captureOutput();
    await stackSubcommand.run(["up", manifestPath, modulesPath], { cwd: directory });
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
});

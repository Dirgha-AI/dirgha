import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSubcommand, stackSubcommand } from "../index.js";
import { availableModules, stackManifest } from "../../../stack/__tests__/fixtures.js";
import type { StackLockfile } from "../../../stack/types.js";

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
    await rm(directory, { recursive: true, force: true });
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
    expect(output.stdout).toContain("YAML is not implemented");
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

  it("up without --dry-run refuses explicitly", async () => {
    const output = captureOutput();
    const code = await stackSubcommand.run(["up", manifestPath, modulesPath], {
      cwd: directory,
    });
    output.restore();
    expect(code).toBe(2);
    expect(output.stderr).toContain("STACK_UP_NOT_IMPLEMENTED");
    expect(output.stderr).toContain("real service startup is not implemented");
    expect(output.stdout).toBe("");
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

/**
 * DI7 microVM tier + snapshot/restore tests.
 *
 * Covers:
 *  - KVM (/dev/kvm) and provider-binary detection without executing anything;
 *  - honest available:false + reason when KVM/binary is absent;
 *  - explicit microVM requests fail closed with a named unavailable error and
 *    never silently fall back to bwrap (auto-detection may still prefer a
 *    usable VM tier and fall through when it is not);
 *  - fake provider snapshot -> destroy -> restore preserves workspace files
 *    and env, and destroy cleans up its resources;
 *  - boot-time measurement hook + p95 metrics;
 *  - CLI provider shells out bounded, with shell:false, JSON over stdin.
 *
 * No KVM or real provider binary is needed; child_process is mocked.
 */

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CliMicroVmProvider,
  FakeMicroVmProvider,
  MicroVmSandbox,
  MicroVmUnavailableError,
  probeMicroVmHost,
  type MicroVmBootSample,
  type MicroVmHostProbe,
} from "../microvm.js";
import { BwrapSandbox } from "../bwrap.js";
import { capabilitiesForTier, describeSandboxAdapter, type SandboxExecOptions } from "../index.js";
import { selectSandbox } from "../select.js";
import { constants } from "node:fs";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, platform: vi.fn(() => "linux") };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

const spawnMock = vi.mocked(spawn);
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeAccess(allowed: string[]): {
  access: (path: string, mode: number) => void;
  calls: Array<{ path: string; mode: number }>;
} {
  const calls: Array<{ path: string; mode: number }> = [];
  const access = (path: string, mode: number): void => {
    calls.push({ path, mode });
    if (!allowed.includes(path)) {
      const err = new Error(`ENOENT: access '${path}'`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
  };
  return { access, calls };
}

function readyProbe(): MicroVmHostProbe {
  return {
    available: true,
    reason:
      "microVM host ready: KVM /dev/kvm accessible and provider binary /opt/dirgha-microvm available (VM-grade isolation)",
    kvmPath: "/dev/kvm",
    kvmReadable: true,
    binary: "dirgha-microvm",
    binaryPath: "/opt/dirgha-microvm",
    binaryAvailable: true,
    issues: [],
  };
}

function unavailableProbe(): MicroVmHostProbe {
  return {
    available: false,
    reason: "microVM tier unavailable: KVM device /dev/kvm is not readable/writable",
    kvmPath: "/dev/kvm",
    kvmReadable: false,
    binary: "dirgha-microvm",
    binaryPath: "/opt/dirgha-microvm",
    binaryAvailable: true,
    issues: ["KVM device /dev/kvm is not readable/writable"],
  };
}

function baseExecOpts(overrides: Partial<SandboxExecOptions> = {}): SandboxExecOptions {
  return {
    command: ["/bin/echo", "hi"],
    cwd: "/ws/proj",
    env: { PATH: "/usr/bin:/bin" },
    networkAllowed: false,
    timeoutMs: 5000,
    ...overrides,
  };
}

describe("microVM host probe (no execution)", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("reports available with VM-grade reason when KVM and binary are accessible", () => {
    const { access, calls } = makeAccess(["/dev/kvm", "/opt/dirgha-microvm"]);
    const probe = probeMicroVmHost({
      kvmPath: "/dev/kvm",
      binaryPath: "/opt/dirgha-microvm",
      platform: "linux",
      env: { PATH: "" },
      access,
    });
    expect(probe.available).toBe(true);
    expect(probe.reason).toMatch(/VM-grade isolation/);
    expect(probe.kvmReadable).toBe(true);
    expect(probe.binaryAvailable).toBe(true);
    expect(probe.binaryPath).toBe("/opt/dirgha-microvm");
    expect(calls).toContainEqual({
      path: "/dev/kvm",
      mode: constants.R_OK | constants.W_OK,
    });
    expect(calls).toContainEqual({ path: "/opt/dirgha-microvm", mode: constants.X_OK });
    // Detection must not execute anything.
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("reports honest unavailable + reason when KVM is missing, even if binary exists", () => {
    const { access } = makeAccess(["/opt/dirgha-microvm"]);
    const probe = probeMicroVmHost({
      kvmPath: "/dev/kvm",
      binaryPath: "/opt/dirgha-microvm",
      platform: "linux",
      env: { PATH: "" },
      access,
    });
    expect(probe.available).toBe(false);
    expect(probe.kvmReadable).toBe(false);
    expect(probe.binaryAvailable).toBe(true);
    expect(probe.reason).toMatch(/KVM device \/dev\/kvm is not readable/);
    expect(probe.reason).not.toMatch(/provider binary/);
  });

  it("reports honest unavailable + reason when provider binary is missing", () => {
    const { access } = makeAccess(["/dev/kvm"]);
    const probe = probeMicroVmHost({
      kvmPath: "/dev/kvm",
      binaryPath: "/opt/dirgha-microvm",
      platform: "linux",
      env: { PATH: "" },
      access,
    });
    expect(probe.available).toBe(false);
    expect(probe.kvmReadable).toBe(true);
    expect(probe.binaryAvailable).toBe(false);
    expect(probe.reason).toMatch(/microVM provider binary not executable at \/opt\/dirgha-microvm/);
  });

  it("resolves a bare binary name from PATH and honours DIRGHA_MICROVM_BIN", () => {
    const { access, calls } = makeAccess(["/dev/kvm", "/usr/bin/dirgha-microvm"]);
    const probe = probeMicroVmHost({
      kvmPath: "/dev/kvm",
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin", DIRGHA_MICROVM_BIN: "dirgha-microvm" },
      access,
    });
    expect(probe.available).toBe(true);
    expect(probe.binaryPath).toBe("/usr/bin/dirgha-microvm");
    expect(calls.some((c) => c.path === "/usr/local/bin/dirgha-microvm")).toBe(true);
    expect(calls.some((c) => c.path === "/usr/bin/dirgha-microvm")).toBe(true);
  });

  it("reports unavailable on non-Linux platforms", () => {
    const { access } = makeAccess(["/dev/kvm", "/opt/dirgha-microvm"]);
    const probe = probeMicroVmHost({
      kvmPath: "/dev/kvm",
      binaryPath: "/opt/dirgha-microvm",
      platform: "darwin",
      env: { PATH: "" },
      access,
    });
    expect(probe.available).toBe(false);
    expect(probe.reason).toMatch(/requires Linux with KVM/);
  });
});

describe("MicroVmSandbox availability + no silent fallback", () => {
  it("descriptor is honest unavailable with reason, while declaring VM-tier ceiling", async () => {
    const sb = new MicroVmSandbox({ probe: unavailableProbe });
    const desc = await describeSandboxAdapter(sb);
    expect(desc.tier).toBe("microvm");
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/KVM device/);
    expect(desc.capabilities).toEqual(capabilitiesForTier("microvm"));
    expect(desc.capabilities.isolation).toBe("vm");
    expect(desc.capabilities.snapshot).toBe(true);
    await expect(sb.available()).resolves.toBe(false);
  });

  it("exec/boot/snapshot refuse with a named error when unavailable and never touch the provider", async () => {
    const execHandler = vi.fn(async () => ({
      stdout: "should not run",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-microvm" as const,
    }));
    const provider = new FakeMicroVmProvider({ execHandler });
    const sb = new MicroVmSandbox({ probe: unavailableProbe, provider });
    await expect(sb.exec(baseExecOpts())).rejects.toBeInstanceOf(MicroVmUnavailableError);
    await expect(sb.exec(baseExecOpts())).rejects.toThrow(/Refusing to fall back/);
    await expect(sb.boot("/tmp/ws", {})).rejects.toBeInstanceOf(MicroVmUnavailableError);
    await expect(sb.snapshot("/tmp/ws")).rejects.toBeInstanceOf(MicroVmUnavailableError);
    await expect(sb.restore("snap-1")).rejects.toBeInstanceOf(MicroVmUnavailableError);
    expect(execHandler).not.toHaveBeenCalled();
  });

  it("explicit selectSandbox('microvm') fails closed instead of falling back to bwrap", async () => {
    vi.spyOn(MicroVmSandbox.prototype, "describe").mockResolvedValue({
      tier: "microvm",
      available: false,
      reason: "microVM tier unavailable: KVM device /dev/kvm is not readable/writable",
      capabilities: capabilitiesForTier("microvm"),
    });
    const bwrapSpy = vi.spyOn(BwrapSandbox.prototype, "available").mockResolvedValue(true);
    await expect(selectSandbox("microvm")).rejects.toThrow(
      /MicroVmSandbox is not available on this host:.*KVM device.*Refusing to fall back to a process-level sandbox such as bwrap/,
    );
    expect(bwrapSpy).not.toHaveBeenCalled();
  });

  it("DIRGHA_SANDBOX=microvm also fails closed when unavailable", async () => {
    const previous = process.env.DIRGHA_SANDBOX;
    process.env.DIRGHA_SANDBOX = "microvm";
    try {
      vi.spyOn(MicroVmSandbox.prototype, "describe").mockResolvedValue({
        tier: "microvm",
        available: false,
        reason: "microVM tier unavailable: KVM device /dev/kvm is not readable/writable",
        capabilities: capabilitiesForTier("microvm"),
      });
      await expect(selectSandbox()).rejects.toThrow(/MicroVmSandbox is not available/);
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_SANDBOX;
      else process.env.DIRGHA_SANDBOX = previous;
    }
  });

  it("explicit selectSandbox('microvm') returns MicroVmSandbox when available", async () => {
    vi.spyOn(MicroVmSandbox.prototype, "describe").mockResolvedValue({
      tier: "microvm",
      available: true,
      reason: readyProbe().reason,
      capabilities: capabilitiesForTier("microvm"),
    });
    const sb = await selectSandbox("microvm");
    expect(sb).toBeInstanceOf(MicroVmSandbox);
    expect(sb.platform).toBe("linux-microvm");
    expect(sb.tier).toBe("microvm");
  });

  it("auto-detection prefers an available microVM and falls through when it is not", async () => {
    const availSpy = vi
      .spyOn(MicroVmSandbox.prototype, "available")
      .mockResolvedValue(true);
    await expect(selectSandbox()).resolves.toBeInstanceOf(MicroVmSandbox);
    availSpy.mockResolvedValue(false);
    vi.spyOn(BwrapSandbox.prototype, "available").mockResolvedValue(true);
    await expect(selectSandbox()).resolves.toBeInstanceOf(BwrapSandbox);
  });
});

describe("snapshot/restore with the in-process fake provider", () => {
  it("snapshot -> destroy -> restore preserves workspace files + env and cleans up", async () => {
    const root = tempDir("dirgha-microvm-test-");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "nested"), { recursive: true });
    writeFileSync(join(workspace, "hello.txt"), "hello microvm", "utf8");
    writeFileSync(join(workspace, "nested", "data.json"), '{"n":1}', "utf8");

    let tick = 1000;
    const provider = new FakeMicroVmProvider({
      rootDir: join(root, "provider"),
      now: () => {
        tick += 10;
        return tick;
      },
    });
    const samples: MicroVmBootSample[] = [];
    const sb = new MicroVmSandbox({
      provider,
      probe: readyProbe,
      onBootMeasured: (sample) => samples.push(sample),
    });
    const env = { APP_ENV: "staging", RUN_ID: "run-42" };

    const boot = await sb.boot(workspace, env);
    expect(boot.id).toMatch(/^vm-/);
    expect(boot.bootMs).toBe(10);

    const snap = await sb.snapshot(workspace);
    expect(snap.id).toMatch(/^snap-/);
    expect(provider.hasSnapshot(snap.id)).toBe(true);

    // Destroy the live VM: its workspace is removed.
    await sb.destroy(boot.id);
    expect(existsSync(workspace)).toBe(false);
    expect(provider.hasActiveInstance(boot.id)).toBe(false);

    // Restore from the snapshot into a fresh workspace with files + env intact.
    const restored = await sb.restore(snap.id);
    expect(restored.snapshotId).toBe(snap.id);
    expect(restored.workspace).not.toBe(workspace);
    expect(existsSync(restored.workspace)).toBe(true);
    expect(readFileSync(join(restored.workspace, "hello.txt"), "utf8")).toBe("hello microvm");
    expect(readFileSync(join(restored.workspace, "nested", "data.json"), "utf8")).toBe(
      '{"n":1}',
    );
    expect(restored.env).toEqual(env);
    expect(restored.bootMs).toBe(10);

    // Boot-time measurement hook recorded boot + restore.
    expect(samples.map((s) => s.phase)).toEqual(["boot", "restore"]);
    expect(samples[0].bootMs).toBe(10);
    expect(samples[1].bootMs).toBe(10);
    expect(sb.getBootMetrics()).toMatchObject({
      count: 2,
      p50Ms: 10,
      p95Ms: 10,
      maxMs: 10,
      budgetMs: 2000,
      withinBudget: true,
    });

    // Destroying the snapshot cleans up its storage; restore then fails.
    const snapDir = provider.snapshotDir(snap.id);
    expect(snapDir).not.toBeNull();
    expect(existsSync(snapDir!)).toBe(true);
    await sb.destroy(snap.id);
    expect(existsSync(snapDir!)).toBe(false);
    expect(provider.hasSnapshot(snap.id)).toBe(false);
    await expect(sb.restore(snap.id)).rejects.toThrow(/Unknown microVM snapshot/);

    // Destroying the restored instance removes its restored workspace too.
    await sb.destroy(restored.id);
    expect(existsSync(restored.workspace)).toBe(false);
  });

  it("snapshot accepts an explicit env and reports budget overruns via the hook", async () => {
    const root = tempDir("dirgha-microvm-env-");
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "file.txt"), "x", "utf8");
    let tick = 0;
    const provider = new FakeMicroVmProvider({
      rootDir: join(root, "provider"),
      now: () => {
        tick += 25;
        return tick;
      },
    });
    const samples: MicroVmBootSample[] = [];
    const sb = new MicroVmSandbox({
      provider,
      probe: readyProbe,
      bootBudgetMs: 5,
      onBootMeasured: (sample) => samples.push(sample),
    });
    const snap = await sb.snapshot(workspace, { env: { ONLY: "here" } });
    const restored = await sb.restore(snap.id);
    expect(restored.env).toEqual({ ONLY: "here" });
    expect(readFileSync(join(restored.workspace, "file.txt"), "utf8")).toBe("x");
    expect(samples).toHaveLength(1);
    expect(samples[0].withinBudget).toBe(false);
    expect(sb.getBootMetrics().withinBudget).toBe(false);
    expect(sb.getBootMetrics().p95Ms).toBe(25);
  });

  it("exec delegates to the injected provider once availability is confirmed", async () => {
    const execHandler = vi.fn(async () => ({
      stdout: "guest-ok",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-microvm" as const,
    }));
    const provider = new FakeMicroVmProvider({ execHandler });
    const sb = new MicroVmSandbox({ provider, probe: readyProbe });
    const result = await sb.exec(baseExecOpts());
    expect(result).toEqual({
      stdout: "guest-ok",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-microvm",
    });
    expect(execHandler).toHaveBeenCalledTimes(1);
  });
});

describe("CliMicroVmProvider (bounded, no shell)", () => {
  interface FakeChild extends EventEmitter {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  }

  function makeChild(): FakeChild {
    const child = new EventEmitter() as unknown as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: vi.fn() };
    child.kill = vi.fn();
    return child;
  }

  let children: FakeChild[];
  beforeEach(() => {
    children = [];
    spawnMock.mockReset();
    spawnMock.mockImplementation((() => {
      const child = makeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn);
  });

  it("snapshot shells out with shell:false, JSON on stdin, and parses JSON stdout", async () => {
    const provider = new CliMicroVmProvider({ binaryPath: "/opt/dirgha-microvm", timeoutMs: 1000 });
    const pending = provider.snapshot("/ws/proj", { env: { A: "1" } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [file, args, options] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(file).toBe("/opt/dirgha-microvm");
    expect(args).toEqual(["snapshot"]);
    expect(options.shell).toBe(false);
    const child = children[0];
    expect(child.stdin.end).toHaveBeenCalledWith(
      JSON.stringify({ workspace: "/ws/proj", env: { A: "1" } }),
      "utf8",
    );
    child.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({ id: "snap-cli-1", workspace: "/ws/proj", createdAt: "2026-01-01T00:00:00.000Z" }),
      ),
    );
    child.emit("close", 0);
    const snap = await pending;
    expect(snap).toEqual({
      id: "snap-cli-1",
      workspace: "/ws/proj",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("exec returns a linux-microvm result and refuses an already-aborted signal", async () => {
    const provider = new CliMicroVmProvider({ binaryPath: "/opt/dirgha-microvm", timeoutMs: 1000 });
    const pending = provider.exec(baseExecOpts({ timeoutMs: 500 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const child = children[0];
    child.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ stdout: "ok", stderr: "", exitCode: 0, timedOut: false })),
    );
    child.emit("close", 0);
    const result = await pending;
    expect(result).toEqual({
      stdout: "ok",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-microvm",
    });
    expect((spawnMock.mock.calls[0][2] as unknown as Record<string, unknown>).shell).toBe(false);

    const controller = new AbortController();
    controller.abort();
    spawnMock.mockClear();
    await expect(
      provider.exec(baseExecOpts({ signal: controller.signal })),
    ).rejects.toThrow(/abort signal was already set/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("bounds lifecycle calls with a hard timeout and kills the child", async () => {
    vi.useFakeTimers();
    const provider = new CliMicroVmProvider({ binaryPath: "/opt/dirgha-microvm", timeoutMs: 50 });
    const pending = provider.snapshot("/ws/proj");
    const expectation = expect(pending).rejects.toThrow(/timed out after 50ms/);
    await Promise.resolve();
    const child = children[0];
    await vi.advanceTimersByTimeAsync(50);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("close", null);
    await expectation;
  });
});

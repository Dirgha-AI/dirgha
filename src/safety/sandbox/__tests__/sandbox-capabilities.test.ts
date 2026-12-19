/**
 * DI6 sandbox adapter v2 tests: capability matrix, honest availability
 * reasons, unknown-adapter fail-closed, cgroup lease wiring, seccomp profile,
 * and hardened bwrap argument construction. No real sandbox process runs
 * here; integration coverage is in sandbox-bwrap-integration.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  SANDBOX_CAPABILITY_MATRIX,
  SANDBOX_TIERS,
  capabilitiesForTier,
  describeSandboxAdapter,
  getSandboxCapabilityMatrix,
  sandboxAdapterForTier,
  sandboxReady,
} from "../index.js";
import type { SandboxAdapter, SandboxExecOptions } from "../iface.js";
import { BwrapSandbox, buildBwrapArgs } from "../bwrap.js";
import { MicroVmSandbox } from "../microvm.js";
import { createCgroupLease, detectCgroupV2 } from "../cgroup.js";
import { buildSeccompFilter, seccompProfile, seccompSupported } from "../seccomp.js";
import { selectSandbox } from "../select.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

const accessMock = vi.mocked(accessSync);
const spawnSyncMock = vi.mocked(spawnSync);
const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
function useRealAccessSync(): void {
  accessMock.mockImplementation(actualFs.accessSync as unknown as typeof accessSync);
}

function baseOpts(overrides: Partial<SandboxExecOptions> = {}): SandboxExecOptions {
  return {
    command: ["/bin/echo", "hi"],
    cwd: "/ws/proj",
    env: { PATH: "/usr/bin:/bin" },
    networkAllowed: false,
    timeoutMs: 5000,
    ...overrides,
  };
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  accessMock.mockReset();
  accessMock.mockImplementation((() => {
    const err = new Error("ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }) as unknown as typeof accessSync);
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("capability matrix", () => {
  it("exposes exactly the six tiers with declared capability ceilings", () => {
    expect([...SANDBOX_TIERS]).toEqual([
      "off",
      "bwrap",
      "seatbelt",
      "microvm",
      "landlock-stub",
      "windows-unavailable",
    ]);
    expect(SANDBOX_CAPABILITY_MATRIX.off).toEqual({
      isolation: "none",
      fsIsolation: false,
      networkDeny: false,
      pidsCap: false,
      memoryCap: false,
      seccomp: false,
      snapshot: false,
    });
    expect(SANDBOX_CAPABILITY_MATRIX.bwrap).toMatchObject({
      isolation: "process",
      fsIsolation: true,
      networkDeny: true,
      pidsCap: true,
      memoryCap: true,
      seccomp: true,
      snapshot: false,
    });
    expect(SANDBOX_CAPABILITY_MATRIX.seatbelt).toMatchObject({
      isolation: "process",
      fsIsolation: true,
      networkDeny: true,
      pidsCap: false,
      memoryCap: false,
      seccomp: false,
      snapshot: false,
    });
    expect(SANDBOX_CAPABILITY_MATRIX.microvm).toEqual({
      isolation: "vm",
      fsIsolation: true,
      networkDeny: true,
      pidsCap: true,
      memoryCap: true,
      seccomp: false,
      snapshot: true,
    });
    expect(SANDBOX_CAPABILITY_MATRIX["landlock-stub"].fsIsolation).toBe(false);
    expect(SANDBOX_CAPABILITY_MATRIX["windows-unavailable"].fsIsolation).toBe(false);
  });

  it("reports honest runtime availability + reason for every tier", async () => {
    const matrix = await getSandboxCapabilityMatrix();
    expect(Object.keys(matrix).sort()).toEqual([...SANDBOX_TIERS].sort());
    expect(matrix.off.available).toBe(true);
    expect(matrix.off.reason).toMatch(/no containment/i);
    // Nothing is installed in the mocked host.
    expect(matrix.bwrap.available).toBe(false);
    expect(matrix.bwrap.reason).toMatch(/bubblewrap binary not found/);
    expect(matrix.seatbelt.available).toBe(false);
    expect(matrix.seatbelt.reason).toMatch(/sandbox-exec/);
    expect(matrix.microvm.available).toBe(false);
    expect(matrix.microvm.reason).toMatch(/KVM device .* not readable/);
    expect(matrix.microvm.reason).toMatch(/provider binary/);
    expect(matrix.microvm.capabilities.isolation).toBe("vm");
    expect(matrix["landlock-stub"].available).toBe(false);
    expect(matrix["landlock-stub"].reason).toMatch(/native Landlock helper not shipped/i);
    expect(matrix["windows-unavailable"].available).toBe(false);
    expect(matrix["windows-unavailable"].reason).toMatch(/JobObject|integrity/i);
    // Runtime capabilities must never exceed the declared ceiling.
    for (const tier of SANDBOX_TIERS) {
      const ceiling = SANDBOX_CAPABILITY_MATRIX[tier];
      expect(matrix[tier].capabilities.isolation).toBe(ceiling.isolation);
      for (const key of Object.keys(ceiling) as Array<keyof typeof ceiling>) {
        if (typeof ceiling[key] !== "boolean") continue;
        if (matrix[tier].capabilities[key]) expect(ceiling[key]).toBe(true);
      }
    }
  });

  it("capabilitiesForTier fails closed on an unknown tier", () => {
    expect(() => capabilitiesForTier("docker" as never)).toThrow(/Unknown sandbox tier/);
    expect(() => sandboxAdapterForTier("container" as never)).toThrow(/Unknown sandbox tier/);
    expect(sandboxAdapterForTier("microvm")).toBeInstanceOf(MicroVmSandbox);
  });
});

describe("unknown adapter fails closed", () => {
  it("describeSandboxAdapter rejects an adapter with an unknown platform", async () => {
    const bogus = {
      platform: "docker",
      available: async () => true,
      exec: async () => {
        throw new Error("must not run");
      },
    } as unknown as SandboxAdapter;
    await expect(describeSandboxAdapter(bogus)).rejects.toThrow(/Unknown sandbox adapter platform/);
    await expect(sandboxReady(bogus)).resolves.toBe(false);
  });

  it("describeSandboxAdapter rejects an adapter with an unknown tier", async () => {
    const bogus = {
      platform: "linux-bwrap",
      tier: "container",
      available: async () => true,
      exec: async () => {
        throw new Error("must not run");
      },
    } as unknown as SandboxAdapter;
    await expect(describeSandboxAdapter(bogus)).rejects.toThrow(/Unknown sandbox adapter tier/);
    await expect(sandboxReady(bogus)).resolves.toBe(false);
  });

  it("selectSandbox rejects an unknown adapter name", async () => {
    await expect(selectSandbox("docker")).rejects.toThrow(/Unknown sandbox "docker"/);
  });

  it("describeSandboxAdapter rejects a tier mismatch between adapter and describe()", async () => {
    const mismatch: SandboxAdapter = {
      platform: "linux-bwrap",
      tier: "bwrap",
      available: async () => true,
      describe: async () => ({
        tier: "seatbelt",
        available: true,
        reason: "lying",
        capabilities: capabilitiesForTier("seatbelt"),
      }),
      exec: async () => {
        throw new Error("must not run");
      },
    };
    await expect(describeSandboxAdapter(mismatch)).rejects.toThrow(/tier mismatch/);
  });
});

describe("bwrap adapter hardening", () => {
  it("reports unavailable with the probe failure reason when namespaces are disabled", async () => {
    accessMock.mockImplementation((() => undefined) as unknown as typeof accessSync);
    const sb = new BwrapSandbox({
      resourceLimits: null,
      probe: () => ({ ok: false, reason: "unshare failed: Operation not permitted" }),
    });
    const desc = await sb.describe();
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/Operation not permitted/);
    expect(desc.tier).toBe("bwrap");
  });

  it("reports available with reason + seccomp capability when binary and namespaces work", async () => {
    accessMock.mockImplementation((() => undefined) as unknown as typeof accessSync);
    const sb = new BwrapSandbox({
      resourceLimits: null,
      probe: () => ({ ok: true }),
    });
    const desc = await sb.describe();
    expect(desc.available).toBe(true);
    expect(desc.reason).toMatch(/bubblewrap namespaces available/);
    expect(desc.capabilities.seccomp).toBe(seccompSupported());
    expect(desc.capabilities.pidsCap).toBe(false);
    expect(desc.capabilities.memoryCap).toBe(false);
  });

  it("advertises cgroup pids/memory caps only when a writable cgroup root exists", async () => {
    useRealAccessSync();
    const root = tempDir("dirgha-cgroup-probe-");
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory pids\n");
    const sb = new BwrapSandbox({ cgroupRoot: root });
    expect(detectCgroupV2({ root }).available).toBe(true);
    expect(sb.capabilities().pidsCap).toBe(true);
    expect(sb.capabilities().memoryCap).toBe(true);

    const missing = join(root, "nope");
    expect(detectCgroupV2({ root: missing }).available).toBe(false);
    expect(new BwrapSandbox({ cgroupRoot: missing }).capabilities().pidsCap).toBe(false);
  });

  it("builds read-only-host args, network deny by default, seccomp and block-fd when hardened", () => {
    const args = buildBwrapArgs(baseOpts({ writablePaths: ["/ws/proj"] }), {
      seccompFd: 3,
      gateFd: 4,
    });
    expect(args).toContain("--ro-bind");
    expect(args.slice(args.indexOf("--ro-bind"), args.indexOf("--ro-bind") + 3)).toEqual([
      "--ro-bind",
      "/",
      "/",
    ]);
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--unshare-ipc");
    expect(args).toContain("--unshare-uts");
    expect(args).toContain("--unshare-cgroup-try");
    expect(args).toContain("--seccomp");
    expect(args[args.indexOf("--seccomp") + 1]).toBe("3");
    expect(args).toContain("--block-fd");
    expect(args[args.indexOf("--block-fd") + 1]).toBe("4");
    // cwd explicitly writable exactly once
    const bindIdx = args.indexOf("--bind");
    expect(args.slice(bindIdx, bindIdx + 3)).toEqual(["--bind", "/ws/proj", "/ws/proj"]);
  });

  it("omits --unshare-net only when network is explicitly allowed", () => {
    const args = buildBwrapArgs(baseOpts({ networkAllowed: true }), { seccompFd: 3 });
    expect(args).not.toContain("--unshare-net");
    expect(args).toContain("--seccomp");
  });

  it("refuses to bind the host root writable", async () => {
    const sb = new BwrapSandbox({ resourceLimits: null, probe: () => ({ ok: true }) });
    await expect(
      sb.exec(baseOpts({ writablePaths: ["/"] })),
    ).rejects.toThrow(/refuses to bind the host root/);
  });

  it("never advertises capabilities above the declared bwrap ceiling", () => {
    const caps = new BwrapSandbox().capabilities();
    const ceiling = SANDBOX_CAPABILITY_MATRIX.bwrap;
    expect(caps.isolation).toBe("process");
    for (const key of Object.keys(ceiling) as Array<keyof typeof ceiling>) {
      if (typeof ceiling[key] !== "boolean") continue;
      if (caps[key]) expect(ceiling[key]).toBe(true);
    }
    expect(caps.snapshot).toBe(false);
  });
});

describe("cgroup lease", () => {
  it("writes pids.max/memory.max, attaches the pid, and cleans up", () => {
    useRealAccessSync();
    const root = tempDir("dirgha-cgroup-lease-");
    writeFileSync(join(root, "cgroup.controllers"), "cpu memory pids\n");
    const lease = createCgroupLease({ pidsMax: 32, memoryMaxMb: 128 }, { root });
    expect(lease).not.toBeNull();
    const dir = lease!.dir;
    expect(readFileSync(join(dir, "pids.max"), "utf8").trim()).toBe("32");
    expect(readFileSync(join(dir, "memory.max"), "utf8").trim()).toBe(String(128 * 1024 * 1024));
    lease!.attach(4321);
    expect(readFileSync(join(dir, "cgroup.procs"), "utf8").trim()).toBe("4321");
    lease!.destroy();
    expect(existsSync(dir)).toBe(false);
  });

  it("returns null (honest unavailable) when the cgroup hierarchy is missing", () => {
    const root = tempDir("dirgha-cgroup-missing-");
    expect(createCgroupLease({ pidsMax: 8, memoryMaxMb: 64 }, { root })).toBeNull();
  });
});

describe("seccomp profile", () => {
  it("builds a default-allow filter with an architecture check for x86_64 and aarch64", () => {
    for (const arch of ["x64", "arm64"]) {
      const profile = seccompProfile(arch);
      expect(profile).not.toBeNull();
      expect(profile!.buffer.length % 8).toBe(0);
      expect(profile!.buffer.length).toBeGreaterThan(32);
      expect(profile!.rules.some((r) => r.nr === 435 && r.errno === 38)).toBe(true);
      expect(buildSeccompFilter(arch)).toEqual(profile!.buffer);
    }
  });

  it("returns null for unsupported architectures instead of installing a wrong-arch filter", () => {
    expect(buildSeccompFilter("mips")).toBeNull();
    expect(seccompSupported("mips")).toBe(false);
  });
});

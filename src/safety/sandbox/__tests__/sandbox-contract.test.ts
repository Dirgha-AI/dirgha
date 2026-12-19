/**
 * Contract tests for the sandbox barrel (index.ts) and the adapter
 * interface (iface.ts) — the two files a coverage run reported at 0%.
 *
 * iface.ts is type-only: it has no runtime statements to execute, so it
 * can never leave 0% by being imported. What CAN be pinned is the
 * contract it declares, at runtime:
 *
 *   - every adapter shipped behind the barrel exposes exactly the
 *     SandboxAdapter shape (a SandboxPlatform label plus available()
 *     and exec()), with the platform label the interface promises;
 *   - availability answers are booleans, with the hard-coded v1 answers
 *     (noop: true, landlock: false, windows: false) exact;
 *   - SandboxResult carries exactly the five declared keys;
 *   - the barrel re-exports every adapter, runDirect, selectSandbox and
 *     SANDBOX_NAMES — a missing re-export is a broken public surface.
 *
 * Nothing is actually sandboxed or spawned for real: node:child_process
 * spawn and the node:fs availability probe are mocked, as in
 * sandbox-adapters.test.ts. Per-adapter argument construction and
 * fail-closed behaviour live there and in sandbox-select.test.ts.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as barrel from "../index.js";
import type {
  SandboxAdapter,
  SandboxExecOptions,
  SandboxPlatform,
  SandboxResult,
} from "../iface.js";
import { BwrapSandbox } from "../bwrap.js";
import { LandlockSandbox } from "../landlock.js";
import { MicroVmSandbox } from "../microvm.js";
import { NoopSandbox } from "../noop.js";
import { SeatbeltSandbox } from "../seatbelt.js";
import { WindowsSandbox } from "../windows.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn() };
});

const spawnMock = vi.mocked(spawn);
const accessMock = vi.mocked(accessSync);

/** Exact SandboxResult key set, sorted for comparison. */
const RESULT_KEYS = ["exitCode", "platform", "stderr", "stdout", "timedOut"];

/** All six shipped adapters, in barrel/construction order. */
function allAdapters(): SandboxAdapter[] {
  return [
    new NoopSandbox(),
    new SeatbeltSandbox(),
    new LandlockSandbox(),
    new BwrapSandbox(),
    new MicroVmSandbox(),
    new WindowsSandbox(),
  ];
}

beforeEach(() => {
  // Deterministic probe: nothing is installed on this host.
  accessMock.mockReset();
  accessMock.mockImplementation((() => {
    const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }) as unknown as typeof accessSync);
  spawnMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sandbox barrel (index.ts)", () => {
  it("re-exports every adapter class, runDirect, selectSandbox and SANDBOX_NAMES", () => {
    expect(barrel.NoopSandbox).toBe(NoopSandbox);
    expect(barrel.SeatbeltSandbox).toBe(SeatbeltSandbox);
    expect(barrel.LandlockSandbox).toBe(LandlockSandbox);
    expect(barrel.BwrapSandbox).toBe(BwrapSandbox);
    expect(barrel.MicroVmSandbox).toBe(MicroVmSandbox);
    expect(barrel.WindowsSandbox).toBe(WindowsSandbox);
    expect(barrel.runDirect).toBeTypeOf("function");
    expect(barrel.selectSandbox).toBeTypeOf("function");
    expect(barrel.SANDBOX_NAMES).toBe(barrel.SANDBOX_NAMES);
  });

  it("SANDBOX_NAMES is exactly the six selector names, in order", () => {
    expect([...barrel.SANDBOX_NAMES]).toEqual([
      "noop",
      "seatbelt",
      "landlock",
      "bwrap",
      "microvm",
      "windows",
    ]);
  });
});

describe("SandboxAdapter contract (iface.ts)", () => {
  it("every shipped adapter carries its promised SandboxPlatform label", () => {
    const platforms: SandboxPlatform[] = allAdapters().map((a) => a.platform);
    expect(platforms).toEqual([
      "noop",
      "macos",
      "linux",
      "linux-bwrap",
      "linux-microvm",
      "windows",
    ]);
  });

  it("every shipped adapter exposes available() and exec() functions", () => {
    for (const adapter of allAdapters()) {
      expect(typeof adapter.available, adapter.platform).toBe("function");
      expect(typeof adapter.exec, adapter.platform).toBe("function");
    }
  });

  it("available() always resolves to a boolean; the hard-coded v1 answers are exact", async () => {
    // noop is always available (it does nothing, honestly labelled);
    // landlock and windows claim nothing in v1. bwrap/seatbelt probe the
    // (mocked-missing) binary, so only the boolean shape is pinned here —
    // their probe behaviour is pinned in sandbox-adapters.test.ts.
    await expect(new NoopSandbox().available()).resolves.toBe(true);
    await expect(new LandlockSandbox().available()).resolves.toBe(false);
    await expect(new WindowsSandbox().available()).resolves.toBe(false);
    await expect(new BwrapSandbox().available()).resolves.toBe(false);
    await expect(new MicroVmSandbox().available()).resolves.toBe(false);
    await expect(new SeatbeltSandbox().available()).resolves.toBe(false);
  });

  it("a hand-written SandboxAdapter returning a SandboxResult satisfies the result shape", async () => {
    // The iface contract, exercised from the consumer's side: any object
    // with platform/available/exec is an adapter, and its result carries
    // exactly the five declared keys — no more, no fewer.
    const fake: SandboxAdapter = {
      platform: "noop",
      available: async () => true,
      exec: async (_opts: SandboxExecOptions): Promise<SandboxResult> => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        platform: "noop",
      }),
    };
    const result = await fake.exec({
      command: ["/bin/true"],
      cwd: "/ws",
      env: {},
      networkAllowed: false,
      timeoutMs: 1000,
    });
    expect(Object.keys(result).sort()).toEqual(RESULT_KEYS);
  });

  it("NoopSandbox.exec (spawn mocked) returns exactly the SandboxResult keys", async () => {
    interface FakeChild extends EventEmitter {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    }
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    spawnMock.mockImplementation((() => child) as unknown as typeof spawn);

    const pending = new NoopSandbox().exec({
      command: ["/bin/true"],
      cwd: "/ws",
      env: {},
      networkAllowed: false,
      timeoutMs: 60_000,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.emit("exit", 0);
    const result = await pending;
    expect(Object.keys(result).sort()).toEqual(RESULT_KEYS);
    expect(result.platform).toBe("noop");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    void (child as unknown as ChildProcess);
  });
});

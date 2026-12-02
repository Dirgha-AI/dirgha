/**
 * Unit tests for the OS-sandbox adapters (src/safety/sandbox/{noop,bwrap,
 * landlock,seatbelt,windows}.ts).
 *
 * These tests pin the COMMAND/ARGUMENT CONSTRUCTION and the refusal
 * (fail-closed) behavior of each adapter. Nothing OS-facing is executed:
 * node:child_process.spawn is fully mocked (no bwrap or sandbox-exec
 * binary is ever invoked, and the host need not be Linux or macOS) and
 * node:fs availability probes are mocked. process.platform is stubbed for
 * the Windows adapter's available() check. Everything passes on a Windows
 * host with no sandbox binaries installed.
 *
 * Security focus:
 *  - an adapter may never construct a command line that grants MORE than
 *    the policy asked for;
 *  - an adapter may never silently degrade to unsandboxed execution when
 *    its backing tool is missing (see the Landlock FINDING below);
 *  - malformed/injected policy paths must be refused before any spawn
 *    (only seatbelt does this today — see the report);
 *  - advisory labels that nothing enforces must be visible as such (see
 *    the Windows FINDING below).
 *
 * Tests titled "FINDING (pinned)" encode current, dangerous behavior so a
 * fix deliberately flips them: they document fail-open gaps in the final
 * report rather than silently enshrining them.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync } from "node:fs";
import type { SandboxAdapter, SandboxExecOptions, SandboxResult } from "../sandbox/iface.js";
import { BwrapSandbox } from "../sandbox/bwrap.js";
import { LandlockSandbox } from "../sandbox/landlock.js";
import { NoopSandbox } from "../sandbox/noop.js";
import { SeatbeltSandbox } from "../sandbox/seatbelt.js";
import { WindowsSandbox } from "../sandbox/windows.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn() };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

const spawnMock = vi.mocked(spawn);
const accessMock = vi.mocked(accessSync);

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

// ────────────────────────────────────────────────────────────
// Fake child process + spawn recorder
// ────────────────────────────────────────────────────────────

interface FakeChild {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  on(event: string, listener: (...args: unknown[]) => void): FakeChild;
}

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

interface RecordedSpawn {
  file: string;
  args: string[];
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    stdio?: unknown;
  };
  child: FakeChild;
}

const spawns: RecordedSpawn[] = [];

function lastSpawn(): RecordedSpawn {
  const rec = spawns[spawns.length - 1];
  if (!rec) throw new Error("spawn was never called");
  return rec;
}

function profileOf(rec: RecordedSpawn): string {
  return String(rec.args[1]);
}

/**
 * Source paths (first operand) of every occurrence of a two-operand bwrap
 * flag, e.g. all paths mounted by `--ro-bind`. Exact-string match, so
 * `--ro-bind` never matches `--bind`.
 */
function flagSources(args: readonly string[], flag: string): string[] {
  const sources: string[] = [];
  for (let i = 0; i + 1 < args.length; i++) {
    if (args[i] === flag) sources.push(args[i + 1]);
  }
  return sources;
}

/** Deterministic availability probe: only the listed paths "exist". */
function stubAvailable(paths: readonly string[]): void {
  accessMock.mockImplementation(((path: string) => {
    if (paths.includes(path)) return;
    const err = new Error(
      `ENOENT: no such file or directory, access '${path}'`,
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }) as unknown as typeof accessSync);
}

function baseOpts(overrides: Partial<SandboxExecOptions> = {}): SandboxExecOptions {
  return {
    command: ["/bin/sh", "-c", "echo hi"],
    cwd: "/ws/proj",
    env: { PATH: "/usr/bin:/bin", HOME: "/home/dev" },
    networkAllowed: false,
    timeoutMs: 60_000,
    ...overrides,
  };
}

/**
 * Runs adapter.exec() and settles the mocked child with the given outcome.
 * One setImmediate tick lets async pre-spawn work (e.g. Landlock's
 * availability check) complete first.
 */
async function runAndSettle(
  adapter: Pick<SandboxAdapter, "exec">,
  opts: SandboxExecOptions,
  outcome: { stdout?: string; stderr?: string; exitCode?: number | null } = {},
): Promise<SandboxResult> {
  const pending = adapter.exec(opts);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const rec = lastSpawn();
  if (outcome.stdout !== undefined) rec.child.stdout.emit("data", Buffer.from(outcome.stdout));
  if (outcome.stderr !== undefined) rec.child.stderr.emit("data", Buffer.from(outcome.stderr));
  const code = outcome.exitCode === undefined ? 0 : outcome.exitCode;
  rec.child.emit("exit", code);
  return pending;
}

let originalPlatformDesc: PropertyDescriptor | undefined;

/**
 * process.platform is a non-writable but CONFIGURABLE data property in
 * Node, so defineProperty is the only clean way to stub it.
 */
function stubProcessPlatform(value: string): void {
  originalPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    configurable: true,
    enumerable: true,
    value,
    writable: false,
  });
}

beforeEach(() => {
  spawns.length = 0;
  stubAvailable([]); // deterministic: nothing installed by default
  accessMock.mockClear();
  spawnMock.mockReset();
  spawnMock.mockImplementation(((file: string, args: readonly string[], options?: unknown) => {
    const child = makeFakeChild();
    spawns.push({
      file,
      args: [...args],
      options: (options ?? {}) as unknown as RecordedSpawn["options"],
      child,
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn);
});

afterEach(() => {
  if (originalPlatformDesc) {
    Object.defineProperty(process, "platform", originalPlatformDesc);
    originalPlatformDesc = undefined;
  }
});

// ────────────────────────────────────────────────────────────
// NoopSandbox
// ────────────────────────────────────────────────────────────

describe("NoopSandbox (explicitly-accepted no-isolation fallback)", () => {
  // NoopSandbox runs the command verbatim as the current user with NO
  // isolation. It is only ever "safe" when the caller explicitly accepted
  // no sandbox — DIRGHA_SANDBOX=noop, or shell.ts sandboxMode off/auto.
  // Strict mode refuses any adapter whose platform is 'noop'. What noop
  // DOES guarantee is pinned here: verbatim command, cwd/env pass-through,
  // piped stdio, SIGKILL on timeout and on abort, exit-code mapping, and
  // resolve (never reject) on spawn errors.
  it("reports available()=true — only its platform label says 'no sandbox'", async () => {
    const sb = new NoopSandbox();
    expect(sb.platform).toBe("noop");
    await expect(sb.available()).resolves.toBe(true);
  });

  it("spawns the command verbatim with the caller's cwd/env and piped stdio", async () => {
    const opts = baseOpts();
    const result = await runAndSettle(new NoopSandbox(), opts, { stdout: "hi\n", exitCode: 0 });
    expect(spawns).toHaveLength(1);
    const rec = lastSpawn();
    expect(rec.file).toBe("/bin/sh");
    expect(rec.args).toEqual(["-c", "echo hi"]);
    expect(rec.options.cwd).toBe("/ws/proj");
    expect(rec.options.env).toEqual(opts.env);
    expect(rec.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(result).toEqual({ stdout: "hi\n", stderr: "", exitCode:0, timedOut: false, platform: "noop" });
  });

  it("concatenates every stdout/stderr chunk in arrival order", async () => {
    const sb = new NoopSandbox();
    const pending = sb.exec(baseOpts());
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rec = lastSpawn();
    rec.child.stdout.emit("data", Buffer.from("da"));
    rec.child.stdout.emit("data", Buffer.from("ta"));
    rec.child.stderr.emit("data", Buffer.from("e1"));
    rec.child.stderr.emit("data", Buffer.from("e2"));
    rec.child.emit("exit", 0);
    const result = await pending;
    expect(result.stdout).toBe("data");
    expect(result.stderr).toBe("e1e2");
  });

  it("passes non-zero exit codes through unchanged", async () => {
    const result = await runAndSettle(new NoopSandbox(), baseOpts(), { exitCode: 3 });
    expect(result.exitCode).toBe(3);
  });

  it("maps a signal-kill exit (code null) to -1", async () => {
    const result = await runAndSettle(new NoopSandbox(), baseOpts(), { exitCode: null });
    expect(result.exitCode).toBe(-1);
  });

  it("resolves — never rejects — when the binary cannot be spawned (exitCode -1)", async () => {
    // Fail-closed in the sense that matters for a runner: a missing binary
    // surfaces as a normal result with a failure exit code instead of an
    // unhandled rejection or a hang.
    const sb = new NoopSandbox();
    const pending = sb.exec(baseOpts());
    await new Promise<void>((resolve) => setImmediate(resolve));
    lastSpawn().child.emit("error", new Error("spawn ENOENT"));
    const result = await pending;
    expect(result.exitCode).toBe(-1);
    expect(result.timedOut).toBe(false);
    expect(result.platform).toBe("noop");
  });

  it("kills the child with SIGKILL at the deadline and reports timedOut", async () => {
    vi.useFakeTimers();
    try {
      const sb = new NoopSandbox();
      const pending = sb.exec(baseOpts({ timeoutMs: 100 }));
      await vi.advanceTimersByTimeAsync(99);
      expect(lastSpawn().child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(lastSpawn().child.kill).toHaveBeenCalledWith("SIGKILL");
      lastSpawn().child.emit("exit", null);
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills the child with SIGKILL when the abort signal fires mid-run", async () => {
    const controller = new AbortController();
    const sb = new NoopSandbox();
    const pending = sb.exec(baseOpts({ signal: controller.signal }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    expect(lastSpawn().child.kill).toHaveBeenCalledWith("SIGKILL");
    lastSpawn().child.emit("exit", null);
    const result = await pending;
    expect(result.exitCode).toBe(-1);
  });

  it("DOCUMENTED GAP (pinned): an already-aborted signal is ignored — the child runs to completion", async () => {
    // runDirect registers an 'abort' listener but never checks
    // signal.aborted up front, and AbortSignal never fires 'abort'
    // retroactively. Cancellation requested before exec() therefore has
    // no effect; the child is bounded only by timeoutMs. Not a containment
    // failure (the timeout still applies), but a cancellation fail —
    // reported.
    const controller = new AbortController();
    controller.abort();
    const result = await runAndSettle(
      new NoopSandbox(),
      baseOpts({ signal: controller.signal }),
      { exitCode: 0 },
    );
    expect(lastSpawn().child.kill).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
  });
});

// ────────────────────────────────────────────────────────────
// BwrapSandbox
// ────────────────────────────────────────────────────────────

describe("BwrapSandbox (Linux bubblewrap)", () => {
  it("reports availability straight from an X_OK probe of /usr/bin/bwrap", async () => {
    stubAvailable([BWRAP]);
    await expect(new BwrapSandbox().available()).resolves.toBe(true);
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("reports unavailable when bwrap is missing", async () => {
    await expect(new BwrapSandbox().available()).resolves.toBe(false);
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("builds the full argv: base mounts, cwd bind, ro/rw policy paths, network gate, payload last", async () => {
    const opts = baseOpts({
      readOnlyPaths: ["/data/ro"],
      writablePaths: ["/data/rw", "/cache"],
      command: ["/bin/sh", "-c", "make"],
    });
    const result = await runAndSettle(new BwrapSandbox(), opts, { exitCode: 0 });
    const rec = lastSpawn();
    expect(rec.file).toBe(BWRAP);
    expect(rec.args).toEqual([
      "--die-with-parent",
      "--new-session",
      "--proc", "/proc",
      "--dev", "/dev",
      "--tmpfs", "/tmp",
      "--ro-bind", "/usr", "/usr",
      "--ro-bind", "/etc", "/etc",
      "--ro-bind", "/lib", "/lib",
      "--ro-bind", "/lib64", "/lib64",
      "--bind", "/ws/proj", "/ws/proj",
      "--chdir", "/ws/proj",
      "--ro-bind", "/data/ro", "/data/ro",
      "--bind", "/data/rw", "/data/rw",
      "--bind", "/cache", "/cache",
      "--unshare-net",
      "--unshare-ipc",
      "--unshare-pid",
      "--unshare-uts",
      "--unshare-cgroup-try",
      // `--` ends bubblewrap's option parsing so a payload element that begins
      // with `--` cannot be read as a bwrap flag (e.g. --dev-bind / /).
      "--",
      "/bin/sh", "-c", "make",
    ]);
    // Spawn options pass the caller's cwd/env through unchanged.
    expect(rec.options.cwd).toBe("/ws/proj");
    expect(rec.options.env).toEqual(opts.env);
    expect(rec.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(result.platform).toBe("linux-bwrap");
    expect(result.exitCode).toBe(0);
  });

  it("unshares the network namespace exactly when networkAllowed is false", async () => {
    await runAndSettle(new BwrapSandbox(), baseOpts({ networkAllowed: false }), {});
    expect(lastSpawn().args).toContain("--unshare-net");

    spawnMock.mockClear();
    spawns.length = 0;
    await runAndSettle(new BwrapSandbox(), baseOpts({ networkAllowed: true }), {});
    expect(lastSpawn().args).not.toContain("--unshare-net");
    // The other namespaces are unshared regardless.
    expect(lastSpawn().args).toContain("--unshare-pid");
  });

  it("grants read-only paths as --ro-bind and writable paths as --bind — never swapped", async () => {
    await runAndSettle(
      new BwrapSandbox(),
      baseOpts({ readOnlyPaths: ["/data/ro"], writablePaths: ["/data/rw"] }),
      {},
    );
    const args = lastSpawn().args;
    // A read-only policy path must be mounted read-only — never via --bind.
    expect(flagSources(args, "--ro-bind")).toContain("/data/ro");
    expect(flagSources(args, "--bind")).not.toContain("/data/ro");
    // A writable policy path must be mounted via --bind — never read-only.
    expect(flagSources(args, "--bind")).toContain("/data/rw");
    expect(flagSources(args, "--ro-bind")).not.toContain("/data/rw");
  });

  it("always binds the cwd read-write, even when writablePaths is empty (documented design)", async () => {
    // bwrap.ts deliberately binds cwd RW ("Binds the cwd read-write").
    // A policy that intended cwd to be read-only with only specific
    // subpaths writable therefore gets MORE write access than asked.
    // Pinned as documented behavior — flagged in the report.
    await runAndSettle(new BwrapSandbox(), baseOpts({ writablePaths: [] }), {});
    const args = lastSpawn().args;
    expect(flagSources(args, "--bind")).toContain("/ws/proj");
    expect(flagSources(args, "--ro-bind")).not.toContain("/ws/proj");
  });

  it("FINDING (pinned): payload argv elements are concatenated into bwrap's option region — no end-of-options guard", async () => {
    // opts.command is appended raw to bwrap's argv. bwrap parses argv
    // left-to-right as options until the first non-option token, so a
    // '--'-prefixed payload element is treated as a bwrap FLAG, not as
    // the command. shell.ts is safe only because it always passes
    // ["/bin/sh", "-c", script]; any caller that forwards attacker-
    // controlled data as command elements can grant itself more than the
    // policy asked (e.g. --dev-bind re-exposes real device nodes,
    // --bind re-mounts host paths read-write). A hardened adapter should
    // reject '--'-prefixed command/policy elements — flip this test when
    // that happens.
    await runAndSettle(
      new BwrapSandbox(),
      baseOpts({ command: ["--dev-bind", "/dev", "/dev", "/bin/sh"] }),
      {},
    );
    const args = lastSpawn().args;
    expect(args.slice(-4)).toEqual(["--dev-bind", "/dev", "/dev", "/bin/sh"]);
  });
});

// ────────────────────────────────────────────────────────────
// LandlockSandbox
// ────────────────────────────────────────────────────────────

describe("LandlockSandbox (Linux Landlock — v1 delegates to bwrap)", () => {
  it("reports available()=false in v1 (native helper not shipped) without touching the filesystem", async () => {
    await expect(new LandlockSandbox().available()).resolves.toBe(false);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("delegates to bwrap when bwrap is installed", async () => {
    stubAvailable([BWRAP]);
    const result = await runAndSettle(new LandlockSandbox(), baseOpts(), { exitCode: 0 });
    expect(lastSpawn().file).toBe(BWRAP);
    expect(result.platform).toBe("linux-bwrap");
  });

  it("refuses rather than running uncontained when bwrap is missing", async () => {
    // This adapter's entire purpose is containment. With no bwrap present it used
    // to hand the command to NoopSandbox, so the payload ran as the current user
    // with no isolation and was merely relabelled 'noop'. That was reachable
    // through the DIRGHA_SANDBOX=landlock override, which returns this adapter
    // without an availability check, and through any embedder calling exec()
    // directly. It fails closed now.
    // Call exec() directly rather than through runAndSettle(): that helper drives
    // a spawn, and the whole point is that no spawn happens here. Assert on the
    // spawn mock, because lastSpawn() throws when nothing was spawned.
    await expect(new LandlockSandbox().exec(baseOpts())).rejects.toThrow(/Refusing to run it uncontained/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────
// SeatbeltSandbox
// ────────────────────────────────────────────────────────────

describe("SeatbeltSandbox (macOS sandbox-exec)", () => {
  it("reports availability from an X_OK probe of /usr/bin/sandbox-exec", async () => {
    stubAvailable([SANDBOX_EXEC]);
    await expect(new SeatbeltSandbox().available()).resolves.toBe(true);
    expect(accessMock).toHaveBeenCalledWith(SANDBOX_EXEC, expect.any(Number));
  });

  it("reports unavailable when sandbox-exec is missing", async () => {
    await expect(new SeatbeltSandbox().available()).resolves.toBe(false);
    expect(accessMock).toHaveBeenCalledWith(SANDBOX_EXEC, expect.any(Number));
  });

  it("wraps the command in `sandbox-exec -p <profile>` with deny-default and the network rule", async () => {
    const opts = baseOpts({ networkAllowed: false });
    const result = await runAndSettle(new SeatbeltSandbox(), opts, { exitCode: 0 });
    const rec = lastSpawn();
    expect(rec.file).toBe(SANDBOX_EXEC);
    expect(rec.args[0]).toBe("-p");
    expect(rec.args.slice(2)).toEqual(["/bin/sh", "-c", "echo hi"]);
    const profile = profileOf(rec);
    // Fail-closed root of the profile: everything not explicitly allowed
    // is denied.
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny default)");
    // Network gate follows the policy.
    expect(profile).toContain("(deny network*)");
    expect(profile).not.toContain("(allow network*)");
    // With no explicit paths given, read and write default to the cwd
    // subpath only.
    expect(profile).toContain('(allow file-read* (subpath "/ws/proj")');
    expect(profile).toContain('(allow file-write* (subpath "/ws/proj")');
    // Device escapes are limited to the fixed literal set.
    expect(profile).toContain('(literal "/dev/null")');
    expect(profile).toContain('(literal "/dev/stderr")');
    // Environment passes through unchanged.
    expect(rec.options.cwd).toBe("/ws/proj");
    expect(rec.options.env).toEqual(opts.env);
    expect(result.platform).toBe("macos");
    expect(result.exitCode).toBe(0);
  });

  it("allows network only when networkAllowed is true", async () => {
    await runAndSettle(new SeatbeltSandbox(), baseOpts({ networkAllowed: true }), {});
    const profile = profileOf(lastSpawn());
    expect(profile).toContain("(allow network*)");
    expect(profile).not.toContain("(deny network*)");
  });

  it("scopes reads to readOnlyPaths and writes to writablePaths, granting nothing extra", async () => {
    // When explicit paths ARE given, cwd is NOT implicitly added to either
    // the read or the write set — the profile grants no more than asked.
    await runAndSettle(
      new SeatbeltSandbox(),
      baseOpts({ readOnlyPaths: ["/data/ro"], writablePaths: ["/data/rw"] }),
      {},
    );
    const profile = profileOf(lastSpawn());
    expect(profile).toContain('(allow file-read* (subpath "/data/ro")');
    expect(profile).toContain('(allow file-write* (subpath "/data/rw")');
    expect(profile).not.toContain('subpath "/ws/proj"');
  });

  it("treats empty path arrays as 'grant nothing', never as 'default to cwd'", async () => {
    // `?? [opts.cwd]` only substitutes for null/undefined: an explicit []
    // produces a profile with NO subpath grants, and deny-default blocks
    // everything else. That is the fail-closed direction — pinned so a
    // future "empty means default" change cannot slip in unnoticed.
    await runAndSettle(
      new SeatbeltSandbox(),
      baseOpts({ readOnlyPaths: [], writablePaths: [] }),
      {},
    );
    const profile = profileOf(lastSpawn());
    expect(profile).not.toContain("subpath");
    expect(profile).toContain("(deny default)");
  });

  it("permits spaces in policy paths without refusing them", async () => {
    await runAndSettle(
      new SeatbeltSandbox(),
      baseOpts({ writablePaths: ["/tmp/my dir"] }),
      {},
    );
    expect(profileOf(lastSpawn())).toContain('(subpath "/tmp/my dir")');
  });

  it.each(["(", ")", '"', "\n", "\r", "\t"])(
    "refuses a policy path containing %j — and never spawns anything",
    async (unsafeChar) => {
      const sb = new SeatbeltSandbox();
      await expect(
        sb.exec(baseOpts({ writablePaths: [`/tmp/x${unsafeChar}y`] })),
      ).rejects.toThrow(/unsafe characters/);
      await expect(
        sb.exec(baseOpts({ readOnlyPaths: [`/tmp/x${unsafeChar}y`] })),
      ).rejects.toThrow(/unsafe characters/);
      expect(spawnMock).not.toHaveBeenCalled();
    },
  );

  it("refuses a profile-injection payload that tries to re-open network access", async () => {
    // Attempt to close the subpath literal and append an (allow network*)
    // clause inside the generated profile. buildProfile() must throw
    // before any child process exists.
    const sb = new SeatbeltSandbox();
    await expect(
      sb.exec(baseOpts({ writablePaths: ['/tmp/a") (allow network*) (subpath "/etc'] })),
    ).rejects.toThrow(/unsafe characters/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────
// WindowsSandbox
// ────────────────────────────────────────────────────────────

describe("WindowsSandbox (advisory labeling — no OS containment in v1)", () => {
  it("reports itself unavailable on every platform until real containment exists", async () => {
    // It used to return true on win32, which let shell.ts's strict gate
    // (`platform !== "noop" && available()`) pass while exec() provided no
    // containment at all and set three env labels nothing reads. Returning false
    // routes strict mode to its "no real OS sandbox is available" refusal.
    stubProcessPlatform("win32");
    await expect(new WindowsSandbox().available()).resolves.toBe(false);
    stubProcessPlatform("linux");
    await expect(new WindowsSandbox().available()).resolves.toBe(false);
  });

  it("runs the payload UNCHANGED (no wrapper binary) and annotates the environment", async () => {
    const opts = baseOpts({ networkAllowed: false });
    const result = await runAndSettle(new WindowsSandbox(), opts, { exitCode: 0 });
    const rec = lastSpawn();
    expect(rec.file).toBe("/bin/sh"); // no wrapper at all
    expect(rec.args).toEqual(["-c", "echo hi"]);
    expect(rec.options.cwd).toBe("/ws/proj");
    expect(rec.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(rec.options.env).toEqual({
      ...opts.env,
      DIRGHA_SANDBOX_ACTIVE: "1",
      DIRGHA_RESTRICTED_CWD: "/ws/proj",
      DIRGHA_NETWORK_DISABLED: "1",
    });
    expect(result.platform).toBe("windows");
    expect(result.exitCode).toBe(0);
  });

  it("omits DIRGHA_NETWORK_DISABLED when network is allowed and never mutates the caller's env", async () => {
    const opts = baseOpts({ networkAllowed: true });
    await runAndSettle(new WindowsSandbox(), opts, {});
    const rec = lastSpawn();
    expect(rec.options.env).not.toHaveProperty("DIRGHA_NETWORK_DISABLED");
    expect(rec.options.env).toMatchObject({ DIRGHA_SANDBOX_ACTIVE: "1" });
    // The caller's env object is copied, not mutated in place.
    expect(opts.env).not.toHaveProperty("DIRGHA_SANDBOX_ACTIVE");
  });

  it("FINDING (pinned): 'network disabled' and 'sandbox active' are unenforced labels, not containment", async () => {
    // A repo-wide grep shows NOTHING reads DIRGHA_NETWORK_DISABLED,
    // DIRGHA_SANDBOX_ACTIVE, or DIRGHA_RESTRICTED_CWD, and no Windows
    // kernel primitive (JobObject, integrity level) is applied — exec()
    // is runDirect plus env labels. Yet select.ts labels the adapter
    // platform 'windows' and available() is true on win32, so shell.ts's
    // strict gate (`platform !== "noop" && available()`) PASSES: /sandbox
    // strict on Windows runs commands with zero containment and zero
    // network enforcement under a `[sandbox: windows/strict]` banner.
    // This is the sandbox's most consequential fail-open path. Pinned so
    // a real fix (report unavailable, or label 'noop' until a JobObject
    // helper ships, or throw when networkAllowed is false) flips this
    // test.
    const result = await runAndSettle(
      new WindowsSandbox(),
      baseOpts({ networkAllowed: false }),
      { stdout: "hi" },
    );
    // The payload executes directly, as the current user, and succeeds.
    expect(lastSpawn().file).toBe("/bin/sh");
    expect(result.stdout).toBe("hi");
    // The only trace of "network disabled" is a string in the child's env.
    expect(lastSpawn().options.env).toMatchObject({ DIRGHA_NETWORK_DISABLED: "1" });
  });
});

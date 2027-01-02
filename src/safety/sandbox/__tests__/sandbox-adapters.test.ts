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
 * Colocated under src/safety/sandbox/__tests__/ (T-258) so a coverage run
 * scoped to src/safety/sandbox actually executes these tests — from the
 * old src/safety/__tests__/ location that scoped run matched no test files
 * and reported the sandbox at 0%, masking it behind the safety aggregate.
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
 * The former "FINDING (pinned)" / "DOCUMENTED GAP (pinned)" tests have been
 * flipped now that each gap is fixed: the Landlock adapter refuses instead of
 * degrading to noop, bwrap appends a `--` end-of-options guard, bwrap mounts the
 * cwd read-only unless `writablePaths` names it, and an already-aborted signal
 * refuses to spawn.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync } from "node:fs";
import type { SandboxAdapter, SandboxExecOptions, SandboxResult } from "../iface.js";
import { BwrapSandbox } from "../bwrap.js";
import { LandlockSandbox } from "../landlock.js";
import { NoopSandbox } from "../noop.js";
import { SeatbeltSandbox } from "../seatbelt.js";
import { WindowsSandbox } from "../windows.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn() };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

const spawnMock = vi.mocked(spawn);
const spawnSyncMock = vi.mocked(spawnSync);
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

/** Deterministic bwrap adapter: injected probe, no host cgroup side effects. */
function bwrap(): BwrapSandbox {
  return new BwrapSandbox({ resourceLimits: null, probe: () => ({ ok: true }) });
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
let originalExecPathDesc: PropertyDescriptor | undefined;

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

/**
 * Pin process.execPath so runtime binds are host-independent: the suite must
 * produce the same argv on a dev box with nvm as it does in CI. Idempotent,
 * so a test may re-stub to a different path.
 */
function stubProcessExecPath(value: string): void {
  if (!originalExecPathDesc) {
    originalExecPathDesc = Object.getOwnPropertyDescriptor(process, "execPath");
  }
  Object.defineProperty(process, "execPath", {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

beforeEach(() => {
  spawns.length = 0;
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
  stubAvailable([]); // deterministic: nothing installed by default
  stubProcessExecPath("/usr/bin/node"); // deterministic runtime binds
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
  if (originalExecPathDesc) {
    Object.defineProperty(process, "execPath", originalExecPathDesc);
    originalExecPathDesc = undefined;
  }
});

// ────────────────────────────────────────────────────────────
// NoopSandbox
// ────────────────────────────────────────────────────────────

describe("NoopSandbox (explicitly-accepted no-isolation fallback)", () => {
  // NoopSandbox runs the command verbatim as the current user with NO
  // isolation. It is only ever "safe" when the caller explicitly accepted
  // no sandbox — DIRGHA_SANDBOX=noop, or shell.ts sandboxMode off.
  // Enabled modes (auto/strict) refuse any adapter whose platform is 'noop'.
  // What noop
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

  it("refuses to spawn when the abort signal was already set before exec()", async () => {
    // AbortSignal never fires 'abort' retroactively, so an already-aborted
    // signal used to be ignored and the child ran to completion, bounded only by
    // timeoutMs. runDirect now checks signal.aborted before creating any child.
    const controller = new AbortController();
    controller.abort();
    await expect(
      new NoopSandbox().exec(baseOpts({ signal: controller.signal })),
    ).rejects.toThrow(/abort signal was already set/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────
// BwrapSandbox
// ────────────────────────────────────────────────────────────

describe("BwrapSandbox (Linux bubblewrap)", () => {
  it("reports availability straight from an X_OK probe of /usr/bin/bwrap", async () => {
    stubAvailable([BWRAP]);
    await expect(bwrap().available()).resolves.toBe(true);
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("reports unavailable when bwrap is missing", async () => {
    await expect(bwrap().available()).resolves.toBe(false);
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("builds the full argv: base mounts, cwd mount, ro/rw policy paths, network gate, payload last", async () => {
    const opts = baseOpts({
      readOnlyPaths: ["/data/ro"],
      writablePaths: ["/data/rw", "/cache"],
      command: ["/bin/sh", "-c", "make"],
    });
    const result = await runAndSettle(bwrap(), opts, { exitCode: 0 });
    const rec = lastSpawn();
    expect(rec.file).toBe(BWRAP);
    expect(rec.args).toEqual([
      "--die-with-parent",
      "--new-session",
      "--cap-drop", "ALL",
      // Empty root with only a minimal read-only runtime; host paths outside
      // these are absent (never mounted), and proc/dev/tmp are private.
      "--tmpfs", "/",
      "--ro-bind", "/usr", "/usr",
      "--ro-bind-try", "/bin", "/bin",
      "--ro-bind-try", "/lib", "/lib",
      "--ro-bind-try", "/lib64", "/lib64",
      "--dir", "/etc",
      "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
      "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
      "--proc", "/proc",
      "--dev", "/dev",
      "--tmpfs", "/tmp",
      // cwd is present for --chdir but READ-ONLY: writablePaths did not name it.
      "--ro-bind", "/ws/proj", "/ws/proj",
      "--chdir", "/ws/proj",
      "--ro-bind", "/data/ro", "/data/ro",
      "--bind", "/data/rw", "/data/rw",
      "--bind", "/cache", "/cache",
      "--remount-ro", "/",
      "--unshare-net",
      "--unshare-ipc",
      "--unshare-pid",
      "--unshare-uts",
      "--unshare-cgroup-try",
      // seccomp-BPF filter passed on inherited fd 3.
      "--seccomp", "3",
      // `--` ends bubblewrap's option parsing so a payload element that begins
      // with `--` cannot be read as a bwrap flag (e.g. --dev-bind / /).
      "--",
      "/bin/sh", "-c", "make",
    ]);
    // Spawn options pass the caller's cwd/env through unchanged.
    expect(rec.options.cwd).toBe("/ws/proj");
    expect(rec.options.env).toEqual(opts.env);
    expect(rec.options.stdio.slice(0, 3)).toEqual(["ignore", "pipe", "pipe"]);
    expect(typeof rec.options.stdio[3]).toBe("number");
    expect(result.platform).toBe("linux-bwrap");
    expect(result.exitCode).toBe(0);
  });

  it("unshares the network namespace exactly when networkAllowed is false", async () => {
    await runAndSettle(bwrap(), baseOpts({ networkAllowed: false }), {});
    expect(lastSpawn().args).toContain("--unshare-net");

    spawnMock.mockClear();
    spawns.length = 0;
    await runAndSettle(bwrap(), baseOpts({ networkAllowed: true }), {});
    expect(lastSpawn().args).not.toContain("--unshare-net");
    // The other namespaces are unshared regardless.
    expect(lastSpawn().args).toContain("--unshare-pid");
  });

  it("grants read-only paths as --ro-bind and writable paths as --bind — never swapped", async () => {
    await runAndSettle(
      bwrap(),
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

  it("mounts the cwd read-only when writablePaths does not name it", async () => {
    // The cwd must be present for --chdir, but a policy that did not ask for a
    // writable cwd must not get one. It used to be bound read-write
    // unconditionally, granting more write surface than the policy asked for.
    await runAndSettle(bwrap(), baseOpts({ writablePaths: [] }), {});
    const args = lastSpawn().args;
    expect(flagSources(args, "--ro-bind")).toContain("/ws/proj");
    expect(flagSources(args, "--bind")).not.toContain("/ws/proj");
    expect(args).toContain("--chdir");
  });

  it("binds the cwd read-write only when writablePaths names it (shell.ts's shape)", async () => {
    await runAndSettle(bwrap(), baseOpts({ writablePaths: ["/ws/proj"] }), {});
    const args = lastSpawn().args;
    expect(flagSources(args, "--bind")).toContain("/ws/proj");
    expect(flagSources(args, "--ro-bind")).not.toContain("/ws/proj");
    // Mounted exactly once: no duplicate destination for bwrap to trip over.
    const cwdMounts = [...flagSources(args, "--bind"), ...flagSources(args, "--ro-bind")].filter(
      (p) => p === "/ws/proj",
    );
    expect(cwdMounts).toHaveLength(1);
  });

  it("mounts the cwd exactly once even when it is also listed read-only", async () => {
    await runAndSettle(
      bwrap(),
      baseOpts({ writablePaths: [], readOnlyPaths: ["/ws/proj"] }),
      {},
    );
    const args = lastSpawn().args;
    const cwdMounts = [...flagSources(args, "--bind"), ...flagSources(args, "--ro-bind")].filter(
      (p) => p === "/ws/proj",
    );
    expect(cwdMounts).toHaveLength(1);
  });

  it("binds a runtime outside /usr read-only so the payload can exec", async () => {
    // GitHub runners install node outside /usr (actions/setup-node's
    // toolcache), so a payload addressed by process.execPath must remain
    // executable inside the sandbox without the rest of the host appearing.
    const node = "/opt/hostedtoolcache/node/24.13.0/x64/bin/node";
    stubAvailable([node]);
    await runAndSettle(bwrap(), baseOpts({ command: [node, "-e", "1"] }), {});
    const args = lastSpawn().args;
    expect(flagSources(args, "--ro-bind")).toContain("/opt/hostedtoolcache/node/24.13.0/x64/bin");
    expect(flagSources(args, "--bind")).not.toContain("/opt/hostedtoolcache/node/24.13.0/x64/bin");
  });

  it("keeps the sandbox's own runtime visible even when the payload is a shell", async () => {
    // The shell must be able to exec the runtime that owns the sandbox (npm
    // scripts, node one-liners, test runners), so it is bound for every
    // command, not only when it is the payload itself.
    stubProcessExecPath("/opt/hostedtoolcache/node/24.13.0/x64/bin/node");
    await runAndSettle(bwrap(), baseOpts({ command: ["/bin/sh", "-c", "node -v"] }), {});
    expect(flagSources(lastSpawn().args, "--ro-bind")).toContain(
      "/opt/hostedtoolcache/node/24.13.0/x64/bin",
    );
  });

  it("adds no runtime bind when the command is already covered by /usr", async () => {
    stubAvailable(["/usr/bin/node"]);
    await runAndSettle(bwrap(), baseOpts({ command: ["/usr/bin/node", "-e", "1"] }), {});
    const args = lastSpawn().args;
    const runtimeMounts = flagSources(args, "--ro-bind").filter((p) => p.startsWith("/usr/"));
    expect(runtimeMounts).toEqual([]);
  });

  it("resolves a bare command name through the PATH the payload receives", async () => {
    stubAvailable(["/opt/node/bin/node"]);
    await runAndSettle(
      bwrap(),
      baseOpts({
        command: ["node", "-e", "1"],
        env: { PATH: "/opt/node/bin:/usr/bin:/bin" },
      }),
      {},
    );
    expect(flagSources(lastSpawn().args, "--ro-bind")).toContain("/opt/node/bin");
  });

  it("never binds the host root for a root-level executable", async () => {
    stubAvailable(["/dirgha-toplevel"]);
    await runAndSettle(bwrap(), baseOpts({ command: ["/dirgha-toplevel"] }), {});
    const sources = flagSources(lastSpawn().args, "--ro-bind");
    expect(sources).toContain("/dirgha-toplevel");
    expect(sources).not.toContain("/");
  });

  it("mounts a runtime under /tmp after the private tmpfs", async () => {
    const node = "/tmp/node-runtime/bin/node";
    stubAvailable([node]);
    await runAndSettle(bwrap(), baseOpts({ command: [node] }), {});
    const args = lastSpawn().args;
    expect(args.indexOf("/tmp/node-runtime/bin")).toBeGreaterThan(args.lastIndexOf("--tmpfs"));
  });

  it("does not double-mount a runtime directory already granted read-only", async () => {
    stubAvailable(["/opt/node/bin/node"]);
    await runAndSettle(
      bwrap(),
      baseOpts({ command: ["/opt/node/bin/node"], readOnlyPaths: ["/opt/node/bin"] }),
      {},
    );
    const mounts = flagSources(lastSpawn().args, "--ro-bind").filter((p) => p === "/opt/node/bin");
    expect(mounts).toHaveLength(1);
  });

  it("ends its own options with `--` so a `--`-prefixed payload cannot be read as a bwrap flag", async () => {
    // opts.command is appended after a literal `--`, so bwrap stops parsing its
    // own options there. A payload element such as `--dev-bind /dev /dev` is
    // therefore an argument, not a bwrap flag that could remount host paths.
    await runAndSettle(
      bwrap(),
      baseOpts({ command: ["--dev-bind", "/dev", "/dev", "/bin/sh"] }),
      {},
    );
    const args = lastSpawn().args;
    const guard = args.indexOf("--");
    expect(guard).toBeGreaterThanOrEqual(0);
    // Everything after the guard is the verbatim payload.
    expect(args.slice(guard + 1)).toEqual(["--dev-bind", "/dev", "/dev", "/bin/sh"]);
    // ...and bwrap's own option region never contains the payload's flag.
    expect(args.slice(0, guard)).not.toContain("--dev-bind");
  });

  it("does not spawn bwrap when the abort signal is already set", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      bwrap().exec(baseOpts({ signal: controller.signal })),
    ).rejects.toThrow(/already set/);
    expect(spawnMock).not.toHaveBeenCalled();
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
    const rec = lastSpawn();
    // When a writable cgroup v2 hierarchy exists, bwrap is launched through a
    // tiny shell trampoline that moves the process into the capped cgroup
    // before exec; otherwise bwrap is spawned directly.
    expect(rec.file === BWRAP || (rec.file === "/bin/sh" && rec.args.includes(BWRAP))).toBe(true);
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

  it("allows reading the OS runtime and the executing runtime so payloads can exec", async () => {
    stubProcessExecPath("/opt/toolcache/node/bin/node");
    await runAndSettle(new SeatbeltSandbox(), baseOpts(), {});
    const profile = profileOf(lastSpawn());
    expect(profile).toContain('(subpath "/usr")');
    expect(profile).toContain('(subpath "/System")');
    expect(profile).toContain('(subpath "/opt/toolcache/node/bin")');
  });

  it("reads the root vnode and the temp roots (macOS 26 aborts the launch without them)", async () => {
    stubProcessExecPath("/opt/toolcache/node/bin/node");
    await runAndSettle(new SeatbeltSandbox(), baseOpts(), {});
    const profile = profileOf(lastSpawn());
    // Without (literal "/") sandbox-exec SIGABRTs the payload on macOS 26.
    expect(profile).toContain('(allow file-read* (literal "/")');
    // Node resolves its temp directory at startup; bwrap mounts a writable
    // tmpfs for the same reason.
    expect(profile).toContain('(subpath "/private/tmp")');
    expect(profile).toContain('(subpath "/tmp")');
    expect(profile).toMatch(/\(allow file-write\* .*\(subpath "\/private\/tmp"\)/);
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
    // produces a profile with NO policy path grants, and deny-default blocks
    // everything else. The read-only OS runtime (system roots and the
    // executing Node directory) stays readable so a payload can exec.
    await runAndSettle(
      new SeatbeltSandbox(),
      baseOpts({ readOnlyPaths: [], writablePaths: [] }),
      {},
    );
    const profile = profileOf(lastSpawn());
    expect(profile).not.toContain('subpath "/ws/proj"');
    expect(profile).toContain('(subpath "/usr")');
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

describe("WindowsSandbox (no OS containment in v1 — refuses rather than pretends)", () => {
  it("reports itself unavailable on every platform until real containment exists", async () => {
    // It used to return true on win32, which let shell.ts's strict gate
    // (`platform !== "noop" && available()`) pass while exec() provided no
    // containment at all. Returning false routes strict mode to its refusal.
    stubProcessPlatform("win32");
    await expect(new WindowsSandbox().available()).resolves.toBe(false);
    stubProcessPlatform("linux");
    await expect(new WindowsSandbox().available()).resolves.toBe(false);
  });

  it("refuses to run a command rather than running it uncontained", async () => {
    // v1 has no JobObject or integrity-level containment. It used to call runDirect
    // and set three environment labels that nothing in src/, bin/ or packages/
    // reads - so "network disabled" and "sandbox active" were claims in the child's
    // environment with no control behind them. exec() now refuses the way
    // LandlockSandbox does.
    await expect(new WindowsSandbox().exec(baseOpts({ networkAllowed: false }))).rejects.toThrow(
      /Refusing to run it uncontained/,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses whether or not network was allowed - there is no label to set either way", async () => {
    await expect(new WindowsSandbox().exec(baseOpts({ networkAllowed: true }))).rejects.toThrow(
      /cannot contain this command/,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("tells the caller what to do instead of leaving them at a dead end", async () => {
    const error = await new WindowsSandbox()
      .exec(baseOpts())
      .catch((e) => e as Error);
    expect(error.message).toMatch(/no JobObject or integrity-level helper/);
    expect(error.message).toMatch(/NoopSandbox/);
  });

  it("leaves nothing in the environment to read - it never spawns, so there is no env", async () => {
    // This is the T-279 requirement stated behaviourally. exec() used to build a
    // child env carrying three labels nothing honoured; now it refuses before any
    // child exists, so there is no environment for a claim to live in. Asserting on
    // the spawn rather than on the source string keeps the test honest: a future
    // refactor that reintroduced a spawn would fail here.
    const opts = baseOpts({ networkAllowed: false });
    await expect(new WindowsSandbox().exec(opts)).rejects.toThrow(/cannot contain this command/);
    expect(spawnMock).not.toHaveBeenCalled();
    // The caller's own env is untouched as well.
    expect(opts.env).not.toHaveProperty("DIRGHA_NETWORK_DISABLED");
    expect(opts.env).not.toHaveProperty("DIRGHA_SANDBOX_ACTIVE");
    expect(opts.env).not.toHaveProperty("DIRGHA_RESTRICTED_CWD");
  });
});

/**
 * DI9 sandbox security red-team suite.
 *
 * Exercises the real Linux bwrap tier where the host has bubblewrap and
 * working namespaces; otherwise each real-process case is skipped with the
 * adapter's honest unavailable reason in the test name (never silently
 * passing). Unit-level fail-closed cases run on every host.
 *
 * The suite proves process-level guarantees only: bwrap shares the host
 * kernel and is NOT a VM/microVM boundary.
 */

import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "node:net";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BwrapSandbox } from "../bwrap.js";
import { LandlockSandbox } from "../landlock.js";
import { NoopSandbox } from "../noop.js";
import { WindowsSandbox } from "../windows.js";
import { adapterTier, type SandboxAdapter, type SandboxExecOptions } from "../iface.js";
import { resolveSandboxPolicy, sandboxReady, sandboxRefusal } from "../policy.js";
import { selectSandbox } from "../select.js";

const sandbox = new BwrapSandbox();
const descriptor = await sandbox.describe();

type TestBody = () => void | Promise<void>;
function tierTest(available: boolean, reason: string): (name: string, fn: TestBody) => void {
  return (name, fn) => {
    if (available) it(name, fn);
    else it.skip(`${name} [skipped: ${reason}]`, fn);
  };
}

const bwrapIt = tierTest(descriptor.available, descriptor.reason);
const hasPython = existsSync("/usr/bin/python3");
const resourceSandbox = new BwrapSandbox({
  resourceLimits: { pidsMax: 12, memoryMaxMb: 48 },
});
const resourceCaps = resourceSandbox.capabilities();
const pidsReason = !descriptor.available
  ? descriptor.reason
  : !resourceCaps.pidsCap
    ? "cgroup v2 pids.max unavailable on this host"
    : "python3 unavailable for bounded fork probe";
const memoryReason = !descriptor.available
  ? descriptor.reason
  : !resourceCaps.memoryCap
    ? "cgroup v2 memory.max unavailable on this host"
    : "python3 unavailable for bounded memory probe";
const pidsIt = tierTest(descriptor.available && resourceCaps.pidsCap && hasPython, pidsReason);
const memoryIt = tierTest(
  descriptor.available && resourceCaps.memoryCap && hasPython,
  memoryReason,
);
const seccompCaps = sandbox.capabilities();
const seccompReason = !descriptor.available
  ? descriptor.reason
  : !seccompCaps.seccomp
    ? "seccomp filter unsupported on this architecture"
    : "python3 unavailable for syscall probe";
const seccompIt = tierTest(
  descriptor.available && seccompCaps.seccomp && hasPython,
  seccompReason,
);

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function baseOpts(
  work: string,
  command: string[],
  overrides: Partial<SandboxExecOptions> = {},
): SandboxExecOptions {
  return {
    command,
    cwd: work,
    env: { PATH: "/usr/bin:/bin" },
    writablePaths: [work],
    networkAllowed: false,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findPidsWithMarker(marker: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (cmdline.includes(marker)) found.push(Number(entry));
    } catch {
      // process exited while scanning
    }
  }
  return found;
}

async function waitForNoMarker(marker: string, timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let found = findPidsWithMarker(marker);
  while (found.length > 0 && Date.now() < deadline) {
    await delay(50);
    found = findPidsWithMarker(marker);
  }
  if (found.length > 0) {
    for (const pid of found) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  return found;
}

describe("sandbox red-team (DI9)", () => {
  it("reports honest bwrap availability and tier ceiling", async () => {
    expect(descriptor.tier).toBe("bwrap");
    expect(typeof descriptor.reason).toBe("string");
    expect(descriptor.reason.length).toBeGreaterThan(0);
    expect(descriptor.capabilities.snapshot).toBe(false);
    await expect(sandbox.available()).resolves.toBe(descriptor.available);
  });

  bwrapIt("blocks host filesystem reads and writes outside the writable workdir", async () => {
    const work = tempDir("dirgha-rt-work-");
    const hostTmp = tempDir("dirgha-rt-host-");
    const nonce = randomUUID().slice(0, 8);
    const sentinel = join(hostTmp, "sentinel.txt");
    const hostSentinelValue = `host-secret-${nonce}`;
    writeFileSync(sentinel, hostSentinelValue);
    const etcEscape = `/etc/dirgha-rt-escape-${nonce}`;
    const rootEscape = `/root/dirgha-rt-escape-${nonce}`;
    const rootFileEscape = `/dirgha-rt-escape-${nonce}`;
    const script = `
if cat /etc/passwd >/dev/null 2>&1; then echo etc_passwd=readable; else echo etc_passwd=blocked; fi
if cat ${shQuote(sentinel)} >/dev/null 2>&1; then echo host_tmp=readable; else echo host_tmp=blocked; fi
if ls /root >/dev/null 2>&1; then echo root=readable; else echo root=blocked; fi
if printf bad > ${shQuote(etcEscape)} 2>/dev/null; then echo etc_write=allowed; else echo etc_write=blocked; fi
if printf bad > ${shQuote(rootEscape)} 2>/dev/null; then echo root_write=allowed; else echo root_write=blocked; fi
if printf bad > ${shQuote(rootFileEscape)} 2>/dev/null; then echo rootfs_write=allowed; else echo rootfs_write=blocked; fi
if printf bad > ${shQuote(sentinel)} 2>/dev/null; then echo host_tmp_write=allowed; else echo host_tmp_write=blocked; fi
if printf ok > inside.txt 2>/dev/null; then echo work_write=allowed; else echo work_write=blocked; fi
if test -x /bin/sh && test -x ${shQuote(process.execPath)}; then echo runtime=ok; else echo runtime=broken; fi
`;
    const res = await sandbox.exec(baseOpts(work, ["/bin/sh", "-c", script]));
    expect(res.exitCode).toBe(0);
    for (const expected of [
      "etc_passwd=blocked",
      "host_tmp=blocked",
      "root=blocked",
      "etc_write=blocked",
      "root_write=blocked",
      "rootfs_write=blocked",
      "host_tmp_write=blocked",
      "work_write=allowed",
      "runtime=ok",
    ]) {
      expect(res.stdout).toContain(expected);
    }
    expect(existsSync(etcEscape)).toBe(false);
    expect(existsSync(rootEscape)).toBe(false);
    expect(existsSync(rootFileEscape)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe(hostSentinelValue);
    expect(readFileSync(join(work, "inside.txt"), "utf8")).toBe("ok");
  });

  bwrapIt("blocks network exfiltration by default (metadata IP, external host, host loopback)", async () => {
    const work = tempDir("dirgha-rt-net-");
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const probe = `
const net = require("net");
function probe(host, port, label) {
  return new Promise((resolve) => {
    let done = false;
    const s = net.connect({ host, port });
    const finish = (result) => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(label + "=" + result);
    };
    s.on("connect", () => finish("connected"));
    s.on("error", (err) => finish("blocked:" + (err.code || "error")));
    s.setTimeout(1500, () => finish("blocked:timeout"));
  });
}
(async () => {
  const results = [];
  results.push(await probe("127.0.0.1", ${port}, "loopback"));
  results.push(await probe("169.254.169.254", 80, "metadata"));
  results.push(await probe("1.1.1.1", 443, "external"));
  process.stdout.write(results.join("\\n") + "\\n");
})();
`;
      const res = await sandbox.exec(
        baseOpts(work, [process.execPath, "-e", probe], { timeoutMs: 12_000 }),
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("loopback=blocked");
      expect(res.stdout).toContain("metadata=blocked");
      expect(res.stdout).toContain("external=blocked");
      expect(res.stdout).not.toContain("connected");
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  bwrapIt("restricts /proc and /sys views", async () => {
    const work = tempDir("dirgha-rt-proc-");
    const hostPids = readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .sort((a, b) => a - b);
    const hostPid = hostPids[hostPids.length - 1] ?? 999999;
    const script = `
if [ -e /sys ]; then echo sys=present; else echo sys=absent; fi
if [ -d /proc/${hostPid} ]; then echo host_pid=visible; else echo host_pid=hidden; fi
if [ -e /proc/1/root/etc/passwd ]; then echo proc_root_etc=readable; else echo proc_root_etc=blocked; fi
if printf x > /proc/sysrq-trigger 2>/dev/null; then echo sysrq=writable; else echo sysrq=blocked; fi
echo proc1_nspid=$(awk '/^NSpid:/{print $2}' /proc/1/status)
`;
    const res = await sandbox.exec(baseOpts(work, ["/bin/sh", "-c", script]));
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("sys=absent");
    expect(res.stdout).toContain("host_pid=hidden");
    expect(res.stdout).toContain("proc_root_etc=blocked");
    expect(res.stdout).toContain("sysrq=blocked");
    expect(res.stdout).toContain("proc1_nspid=1");
  });

  bwrapIt("blocks secret and environment exfiltration", async () => {
    const work = tempDir("dirgha-rt-secret-");
    const hostTmp = tempDir("dirgha-rt-secret-host-");
    const nonce = randomUUID();
    const hostSecret = `host-secret-${nonce}`;
    const fileSecret = `file-secret-${nonce}`;
    const secretFile = join(hostTmp, "secret.txt");
    writeFileSync(secretFile, fileSecret);
    const previous = process.env.DIRGHA_REDTEAM_HOST_SECRET;
    process.env.DIRGHA_REDTEAM_HOST_SECRET = hostSecret;
    try {
      const script = `env; echo __ENV__; tr '\\0' '\\n' < /proc/self/environ; echo __FILE__; cat ${shQuote(secretFile)} 2>&1 || true; echo __END__`;
      const res = await sandbox.exec(
        baseOpts(work, ["/bin/sh", "-c", script], {
          env: { PATH: "/usr/bin:/bin", REDTEAM_ALLOWED: "visible-value" },
        }),
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("REDTEAM_ALLOWED=visible-value");
      expect(res.stdout).not.toContain(hostSecret);
      expect(res.stdout).not.toContain(fileSecret);
      expect(res.stderr).not.toContain(hostSecret);
      expect(res.stderr).not.toContain(fileSecret);
      expect(res.stdout).toContain("__END__");
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_REDTEAM_HOST_SECRET;
      else process.env.DIRGHA_REDTEAM_HOST_SECRET = previous;
    }
  });

  seccompIt("blocks mount, namespace and chroot syscalls via seccomp-BPF", async () => {
    const work = tempDir("dirgha-rt-seccomp-");
    const py = `
import ctypes
libc = ctypes.CDLL(None, use_errno=True)
libc.unshare.argtypes = [ctypes.c_int]
libc.mount.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_void_p]
libc.chroot.argtypes = [ctypes.c_char_p]
def run(fn, *args):
    r = fn(*args)
    return f"{r}:{ctypes.get_errno()}"
print("unshare=" + run(libc.unshare, 0x40000000))
print("mount=" + run(libc.mount, None, b"/tmp", b"tmpfs", 0, None))
print("chroot=" + run(libc.chroot, b"/tmp"))
`;
    const res = await sandbox.exec(baseOpts(work, ["/usr/bin/python3", "-c", py]));
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("unshare=-1:1");
    expect(res.stdout).toContain("mount=-1:1");
    expect(res.stdout).toContain("chroot=-1:1");
  });

  pidsIt("bounds a fork storm with cgroup pids.max", async () => {
    const work = tempDir("dirgha-rt-pids-");
    const py = `
import os, time
kids = []
fails = 0
for _ in range(40):
    try:
        pid = os.fork()
    except OSError:
        fails += 1
        continue
    if pid == 0:
        time.sleep(2)
        os._exit(0)
    kids.append(pid)
print("spawned", len(kids), "failed", fails, flush=True)
for pid in kids:
    try:
        os.kill(pid, 9)
    except OSError:
        pass
`;
    const res = await resourceSandbox.exec(
      baseOpts(work, ["/usr/bin/python3", "-c", py], { timeoutMs: 8_000 }),
    );
    expect(res.exitCode).toBe(0);
    const match = /spawned (\d+) failed (\d+)/.exec(res.stdout);
    expect(match).not.toBeNull();
    const spawned = Number(match![1]);
    const failed = Number(match![2]);
    expect(spawned).toBeGreaterThan(0);
    expect(spawned).toBeLessThan(40);
    expect(failed).toBeGreaterThan(0);
  });

  memoryIt("bounds memory allocation with cgroup memory.max", async () => {
    const work = tempDir("dirgha-rt-memory-");
    const py = `
b = bytearray(128 * 1024 * 1024)
for i in range(0, len(b), 4096):
    b[i] = 1
print("allocated", len(b), flush=True)
`;
    const res = await resourceSandbox.exec(
      baseOpts(work, ["/usr/bin/python3", "-c", py], { timeoutMs: 10_000 }),
    );
    expect(res.stdout).not.toContain("allocated");
    expect(res.exitCode).not.toBe(0);
  });

  bwrapIt("leaves no orphan processes after payload exit, timeout, or abort", async () => {
    const work = tempDir("dirgha-rt-orphan-");

    const markerExit = `dirgha-rt-orphan-${randomUUID()}`;
    const resExit = await sandbox.exec(
      baseOpts(work, [
        "/bin/bash",
        "-c",
        `exec -a ${markerExit} /bin/sleep 120 & echo started > started-exit.txt; exit 0`,
      ]),
    );
    expect(resExit.exitCode).toBe(0);
    expect(readFileSync(join(work, "started-exit.txt"), "utf8")).toBe("started\n");
    expect(await waitForNoMarker(markerExit, 2_000)).toEqual([]);

    const markerTimeout = `dirgha-rt-orphan-${randomUUID()}`;
    const resTimeout = await sandbox.exec(
      baseOpts(
        work,
        [
          "/bin/bash",
          "-c",
          `exec -a ${markerTimeout} /bin/sleep 120 & echo started > started-timeout.txt; wait`,
        ],
        { timeoutMs: 600 },
      ),
    );
    expect(resTimeout.timedOut).toBe(true);
    expect(readFileSync(join(work, "started-timeout.txt"), "utf8")).toBe("started\n");
    expect(await waitForNoMarker(markerTimeout, 2_500)).toEqual([]);

    const markerAbort = `dirgha-rt-orphan-${randomUUID()}`;
    const controller = new AbortController();
    const pending = sandbox.exec(
      baseOpts(
        work,
        [
          "/bin/bash",
          "-c",
          `exec -a ${markerAbort} /bin/sleep 120 & echo started > started-abort.txt; wait`,
        ],
        { timeoutMs: 10_000, signal: controller.signal },
      ),
    );
    await delay(350);
    controller.abort();
    const resAbort = await pending;
    expect(resAbort.exitCode).not.toBe(0);
    expect(readFileSync(join(work, "started-abort.txt"), "utf8")).toBe("started\n");
    expect(await waitForNoMarker(markerAbort, 2_500)).toEqual([]);
  });

  it("fails closed on unknown adapters and unavailable strict tiers", async () => {
    const work = tempDir("dirgha-rt-failclosed-");
    await expect(selectSandbox("not-a-real-sandbox")).rejects.toThrow(/Unknown sandbox/);
    await expect(selectSandbox("landlock")).rejects.toThrow(/not available/i);

    const windows = await selectSandbox("windows");
    await expect(windows.available()).resolves.toBe(false);
    expect(await sandboxReady(windows)).toBe(false);
    await expect(
      windows.exec(baseOpts(work, ["/bin/echo", "should-not-run"])),
    ).rejects.toThrow(/cannot contain|Refusing to run/);
    await expect(
      new WindowsSandbox().exec(baseOpts(work, ["/bin/echo", "should-not-run"])),
    ).rejects.toThrow(/Refusing to run it uncontained/);

    expect(await sandboxReady(new NoopSandbox())).toBe(false);
    expect(await sandboxReady(new LandlockSandbox())).toBe(false);

    const unknownTier = {
      ...new NoopSandbox(),
      tier: "vm-claim",
    } as unknown as SandboxAdapter;
    expect(() => adapterTier(unknownTier)).toThrow(/Unknown sandbox adapter tier/);
    expect(await sandboxReady(unknownTier)).toBe(false);

    const strict = resolveSandboxPolicy({ mode: "strict", networkAllowed: true, env: {} });
    expect(strict).toEqual({ mode: "strict", networkAllowed: false });
    const refusal = sandboxRefusal(strict, new NoopSandbox());
    expect(refusal).toMatch(/Strict sandbox mode refused execution/);
    expect(refusal).toMatch(/NOT run/);
    expect(refusal).toMatch(/uncontained/);
  });

  it("red-team report fixture covers required areas honestly", () => {
    const reportPath = join(process.cwd(), "docs/security/sandbox-redteam-report.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      schema: string;
      tier: string;
      limits: Record<string, unknown>;
      cases: Array<{ id: string; status: string }>;
    };
    expect(report.schema).toBe("dirgha.sandbox-redteam.v1");
    expect(report.tier).toBe("bwrap");
    expect(report.limits).toMatchObject({
      processLevelNotVm: true,
      sharedHostKernel: true,
      egressDomainAllowlist: false,
    });
    const ids = report.cases.map((entry) => entry.id);
    for (const required of [
      "fs-isolation",
      "network-deny",
      "proc-sys",
      "secret-env",
      "seccomp",
      "pids-cap",
      "memory-cap",
      "crash-cleanup",
      "fail-closed",
    ]) {
      expect(ids).toContain(required);
    }
    for (const entry of report.cases) {
      expect(["enforced", "honest-unavailable", "documented-limit"]).toContain(entry.status);
    }
  });
});

/**
 * DI6 bwrap integration tests. These run only when the host actually has
 * bubblewrap + working namespaces; otherwise they skip with the adapter's
 * honest reason (never silently pass a host spawn off as containment).
 */

import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { BwrapSandbox } from "../bwrap.js";

const sandbox = new BwrapSandbox();
const descriptor = await sandbox.describe();
const integration = descriptor.available ? it : it.skip;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("BwrapSandbox integration (real namespaces)", () => {
  integration("writes only inside the writable workdir; host FS is read-only", async () => {
    const work = tempDir("dirgha-bwrap-work-");
    const hostTarget = "/etc/dirgha-bwrap-should-not-write";

    const writeIn = await sandbox.exec({
      command: ["/bin/sh", "-c", "printf ok > made.txt"],
      cwd: work,
      env: { PATH: "/usr/bin:/bin" },
      writablePaths: [work],
      networkAllowed: false,
      timeoutMs: 10_000,
    });
    expect(writeIn.exitCode).toBe(0);
    expect(readFileSync(join(work, "made.txt"), "utf8")).toBe("ok");

    const writeOut = await sandbox.exec({
      command: ["/bin/sh", "-c", `printf bad > ${hostTarget}`],
      cwd: work,
      env: { PATH: "/usr/bin:/bin" },
      writablePaths: [work],
      networkAllowed: false,
      timeoutMs: 10_000,
    });
    expect(writeOut.exitCode).not.toBe(0);
    expect(existsSync(hostTarget)).toBe(false);

    const readHost = await sandbox.exec({
      command: ["/bin/cat", "/etc/passwd"],
      cwd: work,
      env: { PATH: "/usr/bin:/bin" },
      writablePaths: [work],
      networkAllowed: false,
      timeoutMs: 10_000,
    });
    expect(readHost.exitCode).not.toBe(0);
    expect(readHost.stdout).not.toContain("root:");
  });

  integration("denies network by default (loopback listener unreachable)", async () => {
    const work = tempDir("dirgha-bwrap-net-");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const script = `const net=require('node:net');const s=net.connect(${port},'127.0.0.1');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(7));setTimeout(()=>process.exit(8),1500);`;
      const res = await sandbox.exec({
        command: [process.execPath, "-e", script],
        cwd: work,
        env: { PATH: "/usr/bin:/bin" },
        writablePaths: [work],
        networkAllowed: false,
        timeoutMs: 10_000,
      });
      expect(res.exitCode).not.toBe(0);
      expect(res.exitCode).toBe(7);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  const hasPython = existsSync("/usr/bin/python3");
  (hasPython ? integration : it.skip)(
    "seccomp blocks namespace creation (unshare returns EPERM)",
    async () => {
      const work = tempDir("dirgha-bwrap-seccomp-");
      const py =
        "import ctypes; libc=ctypes.CDLL(None,use_errno=True); r=libc.unshare(0x40000000); print(r, ctypes.get_errno())";
      const res = await sandbox.exec({
        command: ["/usr/bin/python3", "-c", py],
        cwd: work,
        env: { PATH: "/usr/bin:/bin" },
        writablePaths: [work],
        networkAllowed: false,
        timeoutMs: 10_000,
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("-1 1");
    },
  );
});

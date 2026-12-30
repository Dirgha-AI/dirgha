import * as fs from "node:fs";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireWorkspaceAuditLock,
  auditProcessIsAlive,
  auditProcessStartIdentity,
  createAuditLockFile,
  recoverStaleWorkspaceAuditLock,
  releaseWorkspaceAuditLock,
  withWorkspaceAuditLock,
  withWorkspaceAuditLockAsync,
} from "../audit/audit-lock.js";
import { fileIdentity } from "../audit/audit-storage.js";

const dirs: string[] = [];

async function tempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dirgha-audit-lock-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("workspace audit lock", () => {
  it("runs the operation under an exclusive lock and removes the lock file", async () => {
    const cwd = await tempWorkspace();
    const result = withWorkspaceAuditLock(cwd, () => "done");
    expect(result).toBe("done");
    const lockPath = path.join(cwd, "data", "gateway_audit.lock");
    expect(fs.existsSync(lockPath)).toBe(false);

    const asyncResult = await withWorkspaceAuditLockAsync(cwd, () => 42);
    expect(asyncResult).toBe(42);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it("releases the lock even when the operation throws", async () => {
    const cwd = await tempWorkspace();
    expect(() =>
      withWorkspaceAuditLock(cwd, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(fs.existsSync(path.join(cwd, "data", "gateway_audit.lock"))).toBe(false);
  });

  it("refuses a second live acquisition and succeeds after release", async () => {
    const cwd = await tempWorkspace();
    const lockPath = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const fd = acquireWorkspaceAuditLock(lockPath);
    const identity = fileIdentity(fd);
    try {
      expect(() => acquireWorkspaceAuditLock(lockPath)).toThrow(/locked by another process/);
      expect(recoverStaleWorkspaceAuditLock(lockPath)).toBe("active");
    } finally {
      releaseWorkspaceAuditLock(lockPath, fd, identity);
    }
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(recoverStaleWorkspaceAuditLock(lockPath)).toBe("absent");
  });

  it("recovers a stale lock left by a dead process and re-acquires it", async () => {
    const cwd = await tempWorkspace();
    const lockPath = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "2147483600\n", "utf8");
    expect(recoverStaleWorkspaceAuditLock(lockPath)).toBe("recovered");
    expect(fs.existsSync(lockPath)).toBe(false);

    const fd = acquireWorkspaceAuditLock(lockPath);
    const identity = fileIdentity(fd);
    try {
      expect(fs.existsSync(lockPath)).toBe(true);
    } finally {
      releaseWorkspaceAuditLock(lockPath, fd, identity);
    }
  });

  it("writes a v1 owner record into the lock file", async () => {
    const cwd = await tempWorkspace();
    const lockPath = path.join(cwd, "data", "gateway_audit.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const fd = createAuditLockFile(lockPath);
    const content = fs.readFileSync(lockPath, "utf8");
    expect(content.split("\n")[0]).toBe("dirgha-gateway-audit-lock-v1");
    expect(Number(content.split("\n")[1])).toBe(process.pid);
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
  });

  it("reports process liveness and a stable start identity", () => {
    expect(auditProcessIsAlive(process.pid)).toBe(true);
    expect(auditProcessIsAlive(2_147_483_600)).toBe(false);

    const identity = auditProcessStartIdentity(process.pid);
    expect(identity.length).toBeGreaterThan(0);
    expect(auditProcessStartIdentity(process.pid)).toBe(identity);

    expect(() => auditProcessStartIdentity(0)).toThrow(/Cannot determine audit process identity/);
    expect(() => auditProcessStartIdentity(-1)).toThrow(/Cannot determine audit process identity/);
  });
});

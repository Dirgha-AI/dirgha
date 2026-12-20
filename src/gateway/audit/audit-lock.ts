import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AUDIT_LOCK_TIMEOUT_MS,
  hardenedAuditDataDirs,
  auditTrustDirectoryIdentity,
  fileIdentity,
  identityWithoutChangeTime,
  pathEntryExists,
  readVerifiedAuditFile,
  restrictAuditDirectoriesOnce,
  syncDirectory,
  workspaceAuditPath,
  writeAllSync,
} from "./audit-storage.js";
import { windowsAuditHandle } from "./audit-windows.js";

export function prepareWorkspaceAuditLock(cwd: string): string {
  const dataDir = workspaceAuditPath(cwd, ["data"]);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  workspaceAuditPath(cwd, ["data"]);
  restrictAuditDirectoriesOnce([
    { dir: dataDir, cache: hardenedAuditDataDirs, label: "data" },
  ]);
  return path.join(dataDir, "gateway_audit.lock");
}

export let auditCurrentProcessStartIdentity: string | undefined;

export function auditProcessStartIdentity(pid: number = process.pid): string {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) {
    throw new Error(`Cannot determine audit process identity for ${pid}`);
  }
  if (pid === process.pid && auditCurrentProcessStartIdentity !== undefined) {
    return auditCurrentProcessStartIdentity;
  }
  let identity: string;
  if (process.platform === "win32") {
    const result = windowsAuditHandle("process-start", String(pid));
    if (result.start === undefined) throw new Error(`Cannot determine audit process identity for ${pid}`);
    identity = result.start;
  } else {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      identity = fields[19];
      if (!identity) throw new Error("Missing process start identity");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      identity = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim();
    }
  }
  if (!identity || /[\r\n]/.test(identity)) throw new Error(`Cannot determine audit process identity for ${pid}`);
  if (pid === process.pid) auditCurrentProcessStartIdentity = identity;
  return identity;
}

export function writeWorkspaceAuditLockOwner(fd: number): void {
  const start = Buffer.from(auditProcessStartIdentity()).toString("base64");
  const token = crypto.randomBytes(16).toString("hex");
  writeAllSync(fd, `dirgha-gateway-audit-lock-v1\n${process.pid}\n${start}\n${token}\n`);
  fs.fsyncSync(fd);
}

export function createAuditLockFile(lockPath: string): number {
  const temporary = `${lockPath}.tmp.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    writeWorkspaceAuditLockOwner(fd);
    fs.linkSync(temporary, lockPath);
    try { fs.unlinkSync(temporary); } catch {}
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function auditProcessIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // EPERM and unknown failures are not evidence that a writer is dead.
    return true;
  }
}

export function recoverStaleWorkspaceAuditLock(lockPath: string): "recovered" | "active" | "absent" {
  if (!pathEntryExists(lockPath)) return "absent";
  let lockFile: { raw: Buffer; identity: string };
  try {
    lockFile = readVerifiedAuditFile(lockPath, "Audit writer lock", false);
  } catch (error) {
    // A competing appender can replace the lock between our open and the path
    // identity check, or finish and delete it outright. A replacement proves
    // another writer owns the lock: report it active so acquisition retries.
    // An ENOENT means the lock was already released: report it absent so the
    // caller retries acquisition. Never recover or delete someone else's lock.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    if (String(error).includes("Audit writer lock changed while being read")) return "active";
    throw error;
  }
  const { raw, identity } = lockFile;
  if (raw.length > 512) throw new Error(`Audit writer lock is malformed at ${lockPath}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch (error) {
    throw new Error(`Audit writer lock is malformed at ${lockPath}`, { cause: error });
  }
  const current = /^dirgha-gateway-audit-lock-v1\n([1-9][0-9]*)\n([A-Za-z0-9+/]+={0,2})\n([a-f0-9]{32})\n$/.exec(text);
  const legacy = /^([1-9][0-9]*)\n$/.exec(text);
  const pid = Number(current?.[1] ?? legacy?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || (!current && !legacy)) {
    throw new Error(`Audit writer lock is malformed at ${lockPath}`);
  }
  const ownerAlive = auditProcessIsAlive(pid);
  if (current) {
    let actualStart: string | undefined;
    try {
      actualStart = auditProcessStartIdentity(pid);
    } catch {
      if (ownerAlive || auditProcessIsAlive(pid)) return "active";
    }
    if (actualStart !== undefined) {
      if (actualStart === Buffer.from(current[2], "base64").toString("utf8")) return "active";
    } else if (ownerAlive) {
      return "active";
    }
  } else if (ownerAlive) {
    return "active";
  }
  if (fileIdentity(lockPath) !== identity || (!current && auditProcessIsAlive(pid))) return "active";
  const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  try {
    fs.renameSync(lockPath, stalePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  try {
    if (identityWithoutChangeTime(fileIdentity(stalePath)) !== identityWithoutChangeTime(identity)) {
      throw new Error(`Audit writer lock changed during stale recovery: ${lockPath}`);
    }
    fs.unlinkSync(stalePath);
  } catch (error) {
    if (!pathEntryExists(lockPath)) {
      try { fs.renameSync(stalePath, lockPath); } catch {}
    }
    throw error;
  }
  return "recovered";
}

export function acquireWorkspaceAuditLock(lockPath: string): number {
  try {
    return createAuditLockFile(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const recovery = recoverStaleWorkspaceAuditLock(lockPath);
    if (recovery === "active") {
      throw new Error(`Audit ledger is locked by another process at ${lockPath}`);
    }
    try {
      return createAuditLockFile(lockPath);
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`Audit ledger is locked by another process at ${lockPath}`);
      }
      throw retryError;
    }
  }
}

export function releaseAuditLock(lockPath: string, lockFd: number, identity: string): void {
  fs.closeSync(lockFd);
  if (!pathEntryExists(lockPath) || identityWithoutChangeTime(fileIdentity(lockPath)) !== identityWithoutChangeTime(identity)) {
    throw new Error(`Audit lock changed before release: ${lockPath}`);
  }
  fs.unlinkSync(lockPath);
}

export function releaseWorkspaceAuditLock(lockPath: string, lockFd: number, identity: string): void {
  releaseAuditLock(lockPath, lockFd, identity);
  const dir = path.dirname(lockPath);
  hardenedAuditDataDirs.set(dir, auditTrustDirectoryIdentity(dir));
}

export function withWorkspaceAuditLock<T>(cwd: string, operation: () => T): T {
  const lockPath = prepareWorkspaceAuditLock(cwd);
  const lockFd = acquireWorkspaceAuditLock(lockPath);
  let lockIdentity: string | undefined;
  try {
    lockIdentity = fileIdentity(lockFd);
    return operation();
  } finally {
    releaseWorkspaceAuditLock(lockPath, lockFd, lockIdentity ?? fileIdentity(lockFd));
  }
}

export async function withWorkspaceAuditLockAsync<T>(cwd: string, operation: () => T): Promise<T> {
  const lockPath = prepareWorkspaceAuditLock(cwd);
  const deadline = Date.now() + AUDIT_LOCK_TIMEOUT_MS;
  let lockFd: number | undefined;
  while (lockFd === undefined) {
    try {
      lockFd = createAuditLockFile(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      recoverStaleWorkspaceAuditLock(lockPath);
      if (Date.now() >= deadline) throw new Error(`Audit ledger is locked by another process at ${lockPath}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  let lockIdentity: string | undefined;
  try {
    lockIdentity = fileIdentity(lockFd);
    return operation();
  } finally {
    releaseWorkspaceAuditLock(lockPath, lockFd, lockIdentity ?? fileIdentity(lockFd));
  }
}


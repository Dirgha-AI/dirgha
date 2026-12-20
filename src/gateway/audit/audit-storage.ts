import * as constants from "node:constants";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  restrictDirectoryPermissionsSync,
  restrictFilePermissionsSync,
  restrictPrivatePathsSync,
  writePrivateFileSync,
} from "../../utils/fs.js";
import {
  assertWindowsAuditHandleIdentity,
  auditReadFlags,
  flushAuditDirectoryWindows,
  windowsAuditHandle,
} from "./audit-windows.js";
import { acquireWorkspaceAuditLock, releaseAuditLock } from "./audit-lock.js";

// In-memory or persistent S2 activity record with cryptographic Ed25519 signature
export interface S2LedgerEntry {
  hashVersion: 2;
  index: number;
  timestamp: string;
  tool: string;
  action: string;
  target: string;
  verdict: "ALLOW" | "ESCALATE" | "REFUSE";
  reason: string;
  prevHash: string;
  hash: string;
  ed25519_pubkey_hex?: string;
  ed25519_sig_hex?: string;
}

export interface AuditKeyPair {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  pubKeyHex: string;
}

export interface CachedAuditKeyPair {
  keyPair: AuditKeyPair;
  keyPath: string;
  keyIdentity: string;
  publicIdentity: string;
}

export interface AuditTrustLocation {
  dir: string;
  path: string;
  tipPath: string;
  highwaterPath: string;
}

export interface AuditKeyLocation {
  dir: string;
  keyPath: string;
}

export const auditKeyPairs = new Map<string, CachedAuditKeyPair>();
export const restrictedAuditFiles = new Map<string, string>();
export const hardenedAuditFilePermissions = new Map<string, string>();
export const hardenedAuditDataDirs = new Map<string, string>();
export const hardenedAuditWorkspaceKeyDirs = new Map<string, string>();
export const hardenedAuditKeyDirs = new Map<string, string>();
export const hardenedAuditTrustDirs = new Map<string, string>();
export const AUDIT_WORKSPACE_ID_FILE = "audit_workspace_id";
export const AUDIT_APPEND_INTENT_FILE = "gateway_audit.intent";
export const AUDIT_HASH_VERSION = 2;
export const AUDIT_LOCK_TIMEOUT_MS = 120_000;

export function normalizeAuditPublicKey(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`${label} is not a valid Ed25519 public key`);
  }
  return normalized;
}

export function canonicalWorkspace(cwd: string): string {
  const workspace = fs.realpathSync.native(path.resolve(cwd));
  if (!fs.statSync(workspace).isDirectory()) {
    throw new Error(`Audit workspace is not a directory: ${workspace}`);
  }
  return workspace;
}

export function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function pathEntryExists(value: string): boolean {
  try {
    fs.lstatSync(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function assertNoLinkedSegments(root: string, segments: readonly string[]): string {
  let current = root;
  let missingAncestor = false;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || path.isAbsolute(segment)) {
      throw new Error("Audit paths must be relative and remain inside their configured root");
    }
    current = path.join(current, segment);
    if (missingAncestor) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missingAncestor = true;
        continue;
      }
      throw error;
    }
    const real = fs.realpathSync.native(current);
    if (stat.isSymbolicLink() || comparablePath(real) !== comparablePath(path.resolve(current))) {
      throw new Error(`Audit path contains a symbolic link or junction: ${current}`);
    }
  }
  return current;
}

export function workspaceAuditPath(cwd: string, segments: readonly string[]): string {
  return assertNoLinkedSegments(canonicalWorkspace(cwd), segments);
}

export function auditWorkspaceId(cwd: string): string {
  const idPath = workspaceAuditPath(cwd, ["data", "keys", AUDIT_WORKSPACE_ID_FILE]);
  if (fs.existsSync(idPath)) {
    const { raw } = readVerifiedAuditFile(idPath, "Audit workspace identity", true);
    const id = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(`Audit workspace identity is invalid at ${idPath}`);
    return id;
  }
  return crypto.createHash("sha256").update(canonicalWorkspace(cwd)).digest("hex");
}

export function ensureAuditWorkspaceId(cwd: string): string {
  const idPath = workspaceAuditPath(cwd, ["data", "keys", AUDIT_WORKSPACE_ID_FILE]);
  if (fs.existsSync(idPath)) return auditWorkspaceId(cwd);
  const id = crypto.createHash("sha256").update(canonicalWorkspace(cwd)).digest("hex");
  let fd: number;
  try {
    fd = fs.openSync(idPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return auditWorkspaceId(cwd);
    throw error;
  }
  try {
    writeAllSync(fd, id);
    fs.fsyncSync(fd);
    const identity = restrictPrivateFileOnce(idPath);
    restrictedAuditFiles.set(idPath, identity);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(path.dirname(idPath));
  const keysDir = path.dirname(idPath);
  hardenedAuditWorkspaceKeyDirs.set(keysDir, auditTrustDirectoryIdentity(keysDir));
  return id;
}

export function auditWorkspaceBindingPath(cwd: string, workspaceId: string): string {
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-workspaces"]);
  assertExternalAuditDirectory(cwd, dir);
  return assertNoLinkedSegments(home, [".dirgha", "audit-workspaces", `${workspaceId}.path`]);
}

export function assertAuditWorkspaceBinding(cwd: string, workspaceId = auditWorkspaceId(cwd)): void {
  const bindingPath = auditWorkspaceBindingPath(cwd, workspaceId);
  const { raw } = readVerifiedAuditFile(bindingPath, "Audit workspace binding", true);
  const bound = raw.toString("utf8");
  if (comparablePath(bound) !== comparablePath(canonicalWorkspace(cwd))) {
    throw new Error("Audit workspace identity is bound to a different canonical path");
  }
}

export function commitAuditWorkspaceBinding(
  cwd: string,
  workspaceId: string,
  replace: boolean,
  expectedPrevious?: string,
): void {
  const bindingPath = auditWorkspaceBindingPath(cwd, workspaceId);
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-workspaces"]);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoLinkedSegments(home, [".dirgha", "audit-workspaces"]);
  restrictAuditDirectoriesOnce([
    { dir, cache: hardenedAuditTrustDirs, label: "workspace registry" },
  ]);
  const lockPath = assertNoLinkedSegments(dir, [`${path.basename(bindingPath)}.lock`]);
  const temporary = path.join(dir, `${path.basename(bindingPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let lockFd: number | undefined;
  let lockIdentity: string | undefined;
  let fd: number | undefined;
  try {
    lockFd = acquireWorkspaceAuditLock(lockPath);
    lockIdentity = fileIdentity(lockFd);
    fd = fs.openSync(temporary, "wx", 0o600);
    writeAllSync(fd, canonicalWorkspace(cwd));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (replace) {
      if (expectedPrevious === undefined || fs.readFileSync(bindingPath, "utf8") !== expectedPrevious) {
        throw new Error("Audit workspace binding changed during relocation");
      }
    } else if (pathEntryExists(bindingPath)) {
      throw new Error("Audit workspace binding changed while being created");
    }
    fs.renameSync(temporary, bindingPath);
    const bindingIdentity = restrictPrivateFileOnce(bindingPath);
    restrictedAuditFiles.set(bindingPath, bindingIdentity);
    syncDirectory(dir);
    assertNoLinkedSegments(home, [".dirgha", "audit-workspaces", path.basename(bindingPath)]);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    if (lockFd !== undefined) {
      releaseAuditLock(lockPath, lockFd, lockIdentity ?? fileIdentity(lockFd));
    }
  }
  hardenedAuditTrustDirs.set(dir, auditTrustDirectoryIdentity(dir));
}

export function assertExternalAuditDirectory(cwd: string, dir: string): void {
  const workspace = canonicalWorkspace(cwd);
  const workspaceToDir = path.relative(workspace, dir);
  const dirToWorkspace = path.relative(dir, workspace);
  const contains = (relative: string) => relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  if (contains(workspaceToDir) || contains(dirToWorkspace)) {
    throw new Error("Audit key and trust directories must remain outside the workspace");
  }
}

export function auditTrustLocation(cwd: string): AuditTrustLocation {
  const workspaceId = auditWorkspaceId(cwd);
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-trust"]);
  assertExternalAuditDirectory(cwd, dir);
  return {
    dir,
    path: assertNoLinkedSegments(home, [".dirgha", "audit-trust", `${workspaceId}.pub`]),
    tipPath: assertNoLinkedSegments(home, [".dirgha", "audit-trust", `${workspaceId}.tip`]),
    highwaterPath: assertNoLinkedSegments(home, [".dirgha", "audit-trust", `${workspaceId}.highwater`]),
  };
}

export function auditKeyLocation(cwd: string): AuditKeyLocation {
  const workspaceId = auditWorkspaceId(cwd);
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-keys"]);
  assertExternalAuditDirectory(cwd, dir);
  return {
    dir,
    keyPath: assertNoLinkedSegments(home, [".dirgha", "audit-keys", `${workspaceId}.key`]),
  };
}

export function statIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function fileIdentity(file: string | number): string {
  const stat = typeof file === "number"
    ? fs.fstatSync(file, { bigint: true })
    : fs.statSync(file, { bigint: true });
  return statIdentity(stat);
}

export function identityWithoutChangeTime(identity: string): string {
  return identity.split(":").slice(0, 4).join(":");
}

export function filePermissionIdentity(identity: string): string {
  const parts = identity.split(":");
  return `${parts[0]}:${parts[1]}:${parts[4]}`;
}

export function auditTrustDirectoryIdentity(dir: string): string {
  const stat = fs.statSync(dir, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

export function auditTrustDirectoryObjectIdentity(identity: string): string {
  return identity.split(":").slice(0, 2).join(":");
}

export function restrictAuditDirectoriesOnce(
  entries: readonly { dir: string; cache: Map<string, string>; label: string }[],
): void {
  const states = entries.map(({ dir, cache, label }) => ({
    dir,
    cache,
    label,
    identity: auditTrustDirectoryIdentity(dir),
  }));
  const pending = states.filter(({ dir, cache, identity }) => cache.get(dir) !== identity);
  if (pending.length === 0) return;
  restrictPrivatePathsSync([], pending.map(({ dir }) => dir));
  for (const { dir, cache, label, identity } of pending) {
    const restrictedIdentity = auditTrustDirectoryIdentity(dir);
    if (auditTrustDirectoryObjectIdentity(restrictedIdentity) !== auditTrustDirectoryObjectIdentity(identity)) {
      throw new Error(`Audit ${label} directory changed while restricting permissions`);
    }
    cache.set(dir, restrictedIdentity);
  }
}

export function prepareAuditTrustDirectory(cwd: string): AuditTrustLocation {
  const trust = auditTrustLocation(cwd);
  if (!fs.existsSync(trust.dir)) fs.mkdirSync(trust.dir, { recursive: true, mode: 0o700 });
  assertNoLinkedSegments(fs.realpathSync.native(os.homedir()), [".dirgha", "audit-trust"]);
  restrictAuditDirectoriesOnce([
    { dir: trust.dir, cache: hardenedAuditTrustDirs, label: "trust" },
  ]);
  return trust;
}

export function prepareAuditKeyDirectory(cwd: string): AuditKeyLocation {
  const location = auditKeyLocation(cwd);
  const trust = auditTrustLocation(cwd);
  const workspaceKeysDir = workspaceAuditPath(cwd, ["data", "keys"]);
  for (const dir of [workspaceKeysDir, location.dir, trust.dir]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const home = fs.realpathSync.native(os.homedir());
  assertNoLinkedSegments(home, [".dirgha", "audit-keys"]);
  assertNoLinkedSegments(home, [".dirgha", "audit-trust"]);
  workspaceAuditPath(cwd, ["data", "keys"]);
  restrictAuditDirectoriesOnce([
    { dir: workspaceKeysDir, cache: hardenedAuditWorkspaceKeyDirs, label: "workspace key" },
    { dir: location.dir, cache: hardenedAuditKeyDirs, label: "key" },
    { dir: trust.dir, cache: hardenedAuditTrustDirs, label: "trust" },
  ]);
  return location;
}

export function writeAllSync(fd: number, data: string | Uint8Array): void {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("Could not complete the audit file write");
    offset += written;
  }
}

export function syncDirectory(dir: string): void {
  if (process.platform === "win32") {
    flushAuditDirectoryWindows(dir);
    return;
  }
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}


export function assertOpenedAuditFile(fd: number, file: string): string {
  const opened = fs.fstatSync(fd);
  const named = fs.lstatSync(file);
  if (!opened.isFile() || opened.isSymbolicLink() || !named.isFile() || named.isSymbolicLink()) {
    throw new Error(`Audit pathname is not a regular non-reparse file: ${file}`);
  }
  const identity = fileIdentity(fd);
  if (fileIdentity(file) !== identity) {
    throw new Error(`Audit file changed while opening: ${file}`);
  }
  return identity;
}

export function verifyAuditFile(file: string, label: string, restrict: boolean): string {
  if (process.platform === "win32") {
    const shouldRestrict = restrict &&
      hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(fileIdentity(file));
    const result = windowsAuditHandle("verify", file, shouldRestrict);
    const identity = assertWindowsAuditHandleIdentity(file, result);
    if (shouldRestrict) {
      hardenedAuditFilePermissions.set(file, filePermissionIdentity(identity));
    }
    restrictedAuditFiles.set(file, identity);
    return identity;
  }

  const fd = fs.openSync(file, auditReadFlags());
  try {
    let identity = assertOpenedAuditFile(fd, file);
    if (restrict && hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(identity)) {
      fs.fchmodSync(fd, 0o600);
      identity = fileIdentity(fd);
      if (fileIdentity(file) !== identity) {
        throw new Error(`${label} changed while restricting permissions: ${file}`);
      }
      hardenedAuditFilePermissions.set(file, filePermissionIdentity(identity));
    }
    restrictedAuditFiles.set(file, identity);
    return identity;
  } finally {
    fs.closeSync(fd);
  }
}

export function readVerifiedAuditFile(file: string, label: string, restrict: boolean): { raw: Buffer; identity: string } {
  if (process.platform === "win32") {
    const shouldRestrict = restrict &&
      hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(fileIdentity(file));
    const result = windowsAuditHandle("read", file, shouldRestrict);
    const identity = assertWindowsAuditHandleIdentity(file, result);
    if (shouldRestrict) {
      hardenedAuditFilePermissions.set(file, filePermissionIdentity(identity));
    }
    restrictedAuditFiles.set(file, identity);
    return { raw: Buffer.from(result.data ?? "", "base64"), identity };
  }

  const fd = fs.openSync(file, auditReadFlags());
  try {
    let identity = assertOpenedAuditFile(fd, file);
    if (restrict && hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(identity)) {
      fs.fchmodSync(fd, 0o600);
      identity = fileIdentity(fd);
      if (fileIdentity(file) !== identity) {
        throw new Error(`${label} changed while restricting permissions: ${file}`);
      }
      hardenedAuditFilePermissions.set(file, filePermissionIdentity(identity));
    }
    const raw = fs.readFileSync(fd);
    if (fileIdentity(fd) !== identity || fileIdentity(file) !== identity) {
      throw new Error(`${label} changed while being read: ${file}`);
    }
    restrictedAuditFiles.set(file, identity);
    return { raw, identity };
  } finally {
    fs.closeSync(fd);
  }
}

export function deleteVerifiedAuditFile(file: string, label: string): void {
  if (process.platform === "win32") {
    const result = windowsAuditHandle("delete", file);
    if (pathEntryExists(file)) {
      assertWindowsAuditHandleIdentity(file, result);
      throw new Error(`${label} remained after verified Windows deletion: ${file}`);
    }
    return;
  }
  const fd = fs.openSync(file, auditReadFlags());
  try {
    const identity = assertOpenedAuditFile(fd, file);
    fs.unlinkSync(file);
    if (pathEntryExists(file) && fileIdentity(file) === identity) {
      throw new Error(`${label} remained after deletion: ${file}`);
    }
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(path.dirname(file));
}

export function restrictPrivateFileOnce(file: string): string {
  const identity = fileIdentity(file);
  if (hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(identity)) {
    const stableIdentity = identityWithoutChangeTime(identity);
    restrictFilePermissionsSync(file);
    const restrictedIdentity = fileIdentity(file);
    if (identityWithoutChangeTime(restrictedIdentity) !== stableIdentity) {
      throw new Error(`Audit file changed while restricting permissions: ${file}`);
    }
    restrictedAuditFiles.set(file, restrictedIdentity);
    hardenedAuditFilePermissions.set(file, filePermissionIdentity(restrictedIdentity));
    return restrictedIdentity;
  }
  return identity;
}

export function restrictAuditPathsSync(paths: readonly string[], directories: readonly string[] = []): void {
  const identities = paths.map((file) => fileIdentity(file));
  const pending = paths.filter((file, index) => hardenedAuditFilePermissions.get(file) !== filePermissionIdentity(identities[index]));
  if (pending.length > 0 || directories.length > 0) {
    restrictPrivatePathsSync(pending, directories);
  }
  const pendingSet = new Set(pending);
  for (let i = 0; i < paths.length; i++) {
    const file = paths[i];
    const restrictedIdentity = fileIdentity(file);
    if (pendingSet.has(file)) {
      if (identityWithoutChangeTime(restrictedIdentity) !== identityWithoutChangeTime(identities[i])) {
        throw new Error(`Audit file changed while restricting permissions: ${file}`);
      }
      hardenedAuditFilePermissions.set(file, filePermissionIdentity(restrictedIdentity));
    } else if (restrictedIdentity !== identities[i]) {
      throw new Error(`Audit file changed while restricting permissions: ${file}`);
    }
    restrictedAuditFiles.set(file, restrictedIdentity);
  }
}


export function persistAuditTrustAnchor(
  cwd: string,
  publicKeyHex: string,
  additionalPaths: readonly string[] = [],
): void {
  assertAuditWorkspaceBinding(cwd);
  const configured = process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
  if (configured !== undefined) {
    const trusted = normalizeAuditPublicKey(configured, "DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY");
    if (trusted !== publicKeyHex) {
      throw new Error("Workspace audit signing key does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY");
    }
    for (const file of additionalPaths) verifyAuditFile(file, "Audit public key", true);
    return;
  }

  const trustPath = auditTrustLocation(cwd).path;
  if (fs.existsSync(trustPath)) {
    const { raw } = readVerifiedAuditFile(trustPath, "Audit trust anchor", true);
    const trusted = normalizeAuditPublicKey(
      raw.toString("utf8"),
      `Audit trust anchor at ${trustPath}`,
    );
    if (trusted !== publicKeyHex) {
      throw new Error(`Workspace audit signing key does not match the external trust anchor at ${trustPath}`);
    }
  } else {
    const { dir: trustDir } = prepareAuditTrustDirectory(cwd);
    const fd = fs.openSync(trustPath, "wx", 0o600);
    try {
      writeAllSync(fd, publicKeyHex);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    restrictAuditPathsSync([trustPath, ...additionalPaths]);
    restrictPrivateFileOnce(trustPath);
    syncDirectory(trustDir);
    hardenedAuditTrustDirs.set(trustDir, auditTrustDirectoryIdentity(trustDir));
  }
  for (const file of additionalPaths) verifyAuditFile(file, "Audit public key", true);
}

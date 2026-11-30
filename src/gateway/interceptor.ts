/**
 * Tool call and prompt interception engine for Dirgha Agent Gateway.
 * Evaluates every tool invocation against the LOKAHI WebAssembly gate
 * and declarative policy engine before execution.
 */

import * as constants from "node:constants";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import {
  createPolicyEngine,
  evaluateLokahiGateSync,
  type PolicyEngine,
} from "../safety/policy.js";
import type { PermissionCheck, PermissionDecision } from "../tools/permission.js";
import {
  restrictDirectoryPermissionsSync,
  restrictFilePermissionsSync,
  restrictPrivatePathsSync,
  writePrivateFileSync,
} from "../utils/fs.js";

export interface ToolInterceptionResult {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
  action: PermissionCheck["action"];
  target: string;
}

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

interface CachedAuditKeyPair {
  keyPair: AuditKeyPair;
  keyPath: string;
  keyIdentity: string;
  publicIdentity: string;
}

interface AuditTrustLocation {
  dir: string;
  path: string;
  tipPath: string;
  highwaterPath: string;
}

interface AuditKeyLocation {
  dir: string;
  keyPath: string;
}

const auditKeyPairs = new Map<string, CachedAuditKeyPair>();
const restrictedAuditFiles = new Map<string, string>();
const hardenedAuditFilePermissions = new Map<string, string>();
const hardenedAuditDataDirs = new Map<string, string>();
const hardenedAuditWorkspaceKeyDirs = new Map<string, string>();
const hardenedAuditKeyDirs = new Map<string, string>();
const hardenedAuditTrustDirs = new Map<string, string>();
const AUDIT_WORKSPACE_ID_FILE = "audit_workspace_id";
const AUDIT_APPEND_INTENT_FILE = "gateway_audit.intent";
const AUDIT_HASH_VERSION = 2;
const AUDIT_LOCK_TIMEOUT_MS = 120_000;

function normalizeAuditPublicKey(value: string, label: string): string {
  const normalized = value.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`${label} is not a valid Ed25519 public key`);
  }
  return normalized;
}

function canonicalWorkspace(cwd: string): string {
  const workspace = fs.realpathSync.native(path.resolve(cwd));
  if (!fs.statSync(workspace).isDirectory()) {
    throw new Error(`Audit workspace is not a directory: ${workspace}`);
  }
  return workspace;
}

function comparablePath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function pathEntryExists(value: string): boolean {
  try {
    fs.lstatSync(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertNoLinkedSegments(root: string, segments: readonly string[]): string {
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

function workspaceAuditPath(cwd: string, segments: readonly string[]): string {
  return assertNoLinkedSegments(canonicalWorkspace(cwd), segments);
}

function auditWorkspaceId(cwd: string): string {
  const idPath = workspaceAuditPath(cwd, ["data", "keys", AUDIT_WORKSPACE_ID_FILE]);
  if (fs.existsSync(idPath)) {
    const { raw } = readVerifiedAuditFile(idPath, "Audit workspace identity", true);
    const id = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error(`Audit workspace identity is invalid at ${idPath}`);
    return id;
  }
  return crypto.createHash("sha256").update(canonicalWorkspace(cwd)).digest("hex");
}

function ensureAuditWorkspaceId(cwd: string): string {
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

function auditWorkspaceBindingPath(cwd: string, workspaceId: string): string {
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-workspaces"]);
  assertExternalAuditDirectory(cwd, dir);
  return assertNoLinkedSegments(home, [".dirgha", "audit-workspaces", `${workspaceId}.path`]);
}

function assertAuditWorkspaceBinding(cwd: string, workspaceId = auditWorkspaceId(cwd)): void {
  const bindingPath = auditWorkspaceBindingPath(cwd, workspaceId);
  const { raw } = readVerifiedAuditFile(bindingPath, "Audit workspace binding", true);
  const bound = raw.toString("utf8");
  if (comparablePath(bound) !== comparablePath(canonicalWorkspace(cwd))) {
    throw new Error("Audit workspace identity is bound to a different canonical path");
  }
}

function commitAuditWorkspaceBinding(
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

function assertExternalAuditDirectory(cwd: string, dir: string): void {
  const workspace = canonicalWorkspace(cwd);
  const workspaceToDir = path.relative(workspace, dir);
  const dirToWorkspace = path.relative(dir, workspace);
  const contains = (relative: string) => relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  if (contains(workspaceToDir) || contains(dirToWorkspace)) {
    throw new Error("Audit key and trust directories must remain outside the workspace");
  }
}

function auditTrustLocation(cwd: string): AuditTrustLocation {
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

function auditKeyLocation(cwd: string): AuditKeyLocation {
  const workspaceId = auditWorkspaceId(cwd);
  const home = fs.realpathSync.native(os.homedir());
  const dir = assertNoLinkedSegments(home, [".dirgha", "audit-keys"]);
  assertExternalAuditDirectory(cwd, dir);
  return {
    dir,
    keyPath: assertNoLinkedSegments(home, [".dirgha", "audit-keys", `${workspaceId}.key`]),
  };
}

function statIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function fileIdentity(file: string | number): string {
  const stat = typeof file === "number"
    ? fs.fstatSync(file, { bigint: true })
    : fs.statSync(file, { bigint: true });
  return statIdentity(stat);
}

function identityWithoutChangeTime(identity: string): string {
  return identity.split(":").slice(0, 4).join(":");
}

function filePermissionIdentity(identity: string): string {
  const parts = identity.split(":");
  return `${parts[0]}:${parts[1]}:${parts[4]}`;
}

function auditTrustDirectoryIdentity(dir: string): string {
  const stat = fs.statSync(dir, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

function auditTrustDirectoryObjectIdentity(identity: string): string {
  return identity.split(":").slice(0, 2).join(":");
}

function restrictAuditDirectoriesOnce(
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

function prepareAuditTrustDirectory(cwd: string): AuditTrustLocation {
  const trust = auditTrustLocation(cwd);
  if (!fs.existsSync(trust.dir)) fs.mkdirSync(trust.dir, { recursive: true, mode: 0o700 });
  assertNoLinkedSegments(fs.realpathSync.native(os.homedir()), [".dirgha", "audit-trust"]);
  restrictAuditDirectoriesOnce([
    { dir: trust.dir, cache: hardenedAuditTrustDirs, label: "trust" },
  ]);
  return trust;
}

function prepareAuditKeyDirectory(cwd: string): AuditKeyLocation {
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

function writeAllSync(fd: number, data: string | Uint8Array): void {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) throw new Error("Could not complete the audit file write");
    offset += written;
  }
}

function syncDirectory(dir: string): void {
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

// libuv ignores unknown Windows CreateFile flags, including a numeric
// FILE_FLAG_OPEN_REPARSE_POINT passed to fs.openSync. Keep the Win32 work in a
// short built-in helper so every sensitive read, ACL change, and journal
// deletion is bound to the same verified handle. It is compiled once per
// process with the Windows SDK already present on supported Node hosts.
const WINDOWS_AUDIT_HANDLE_SOURCE = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class DirghaAuditHandle {
  private const uint FileAttributeReparsePoint = 0x00000400;
  private const uint FileAttributeDirectory = 0x00000010;
  private const uint FileFlagOpenReparsePoint = 0x00200000;
  private const uint FileFlagBackupSemantics = 0x02000000;
  private const uint FileShareRead = 0x00000001;
  private const uint FileShareWrite = 0x00000002;
  private const uint FileShareDelete = 0x00000004;
  private const uint OpenExisting = 3;
  private const uint GenericRead = 0x80000000;
  private const uint GenericWrite = 0x40000000;
  private const uint ReadControl = 0x00020000;
  private const uint WriteOwner = 0x00080000;
  private const uint WriteDac = 0x00040000;
  private const uint DeleteAccess = 0x00010000;
  private const int OwnerSecurityInformation = 0x00000001;
  private const int DaclSecurityInformation = 0x00000004;
  private const int ProtectedDaclSecurityInformation = unchecked((int)0x80000000);
  private const int FileObjectType = 1;
  private const int FileDispositionInfo = 4;

  [StructLayout(LayoutKind.Sequential)]
  private struct FileInformation {
    public uint Attributes;
    public FileTime CreationTime;
    public FileTime LastAccessTime;
    public FileTime LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
    public long Size { get { return ((long)FileSizeHigh << 32) | FileSizeLow; } }
    public ulong Index { get { return ((ulong)FileIndexHigh << 32) | FileIndexLow; } }
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FileTime {
    public uint Low;
    public uint High;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FileDisposition {
    [MarshalAs(UnmanagedType.I4)]
    public int Delete;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr handle);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(IntPtr handle, out FileInformation information);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder path, uint length, uint flags);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool FlushFileBuffers(IntPtr handle);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetFileInformationByHandle(IntPtr handle, int informationClass,
    ref FileDisposition information, uint size);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetSecurityDescriptorOwner(IntPtr descriptor,
    out IntPtr owner, [MarshalAs(UnmanagedType.Bool)] out bool defaulted);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetSecurityDescriptorDacl(IntPtr descriptor,
    [MarshalAs(UnmanagedType.Bool)] out bool present, out IntPtr dacl,
    [MarshalAs(UnmanagedType.Bool)] out bool defaulted);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern int SetSecurityInfo(IntPtr handle, int objectType, int securityInformation,
    IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern int GetSecurityInfo(IntPtr handle, int objectType, int securityInformation,
    out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);

  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr LocalFree(IntPtr handle);

  private const uint ProcessQueryLimitedInformation = 0x00001000;

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr process, out FileTime creation, out FileTime exit,
    out FileTime kernel, out FileTime user);

  private static void Win32(bool success, string operation) {
    if (!success) throw new InvalidOperationException(operation + " failed: " + Marshal.GetLastWin32Error());
  }

  private static IntPtr Open(string path, uint access, bool directory) {
    uint flags = FileFlagOpenReparsePoint | (directory ? FileFlagBackupSemantics : 0);
    IntPtr handle = CreateFileW(path, access,
      FileShareRead | FileShareWrite | FileShareDelete, IntPtr.Zero, OpenExisting, flags, IntPtr.Zero);
    if (handle == new IntPtr(-1)) {
      throw new InvalidOperationException("CreateFileW failed: " + Marshal.GetLastWin32Error());
    }
    return handle;
  }

  private static FileInformation Information(IntPtr handle) {
    FileInformation information;
    Win32(GetFileInformationByHandle(handle, out information), "GetFileInformationByHandle");
    return information;
  }

  private static string FinalPath(IntPtr handle) {
    StringBuilder buffer = new StringBuilder(32768);
    uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
    if (length == 0 || length >= buffer.Capacity) {
      throw new InvalidOperationException("GetFinalPathNameByHandleW failed: " + Marshal.GetLastWin32Error());
    }
    string value = buffer.ToString();
    if (value.StartsWith(@"\\?\")) {
      value = value.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)
        ? @"\\" + value.Substring(8)
        : value.Substring(4);
    }
    return value;
  }

  private static void Assert(IntPtr handle, string approvedPath, bool directory) {
    FileInformation information = Information(handle);
    if ((information.Attributes & FileAttributeReparsePoint) != 0) {
      throw new InvalidOperationException("Audit pathname resolves to a reparse point");
    }
    if (directory ? (information.Attributes & FileAttributeDirectory) == 0
                  : (information.Attributes & FileAttributeDirectory) != 0) {
      throw new InvalidOperationException("Audit handle has the wrong object type");
    }
    string approved = Path.GetFullPath(approvedPath);
    string actual = FinalPath(handle);
    if (!String.Equals(approved, actual, StringComparison.OrdinalIgnoreCase)) {
      throw new InvalidOperationException("Audit handle final path does not match the approved pathname");
    }
  }

  private static bool SameObject(FileInformation left, FileInformation right) {
    return left.Attributes == right.Attributes && left.VolumeSerialNumber == right.VolumeSerialNumber &&
      left.Index == right.Index && left.NumberOfLinks == right.NumberOfLinks;
  }

  private static bool SameIdentity(FileInformation left, FileInformation right) {
    return SameObject(left, right) && left.Size == right.Size;
  }

  private static void Expected(FileInformation information, string volume, string index, string size) {
    string actualVolume;
    string actualIndex;
    string actualSize;
    Identity(information, out actualVolume, out actualIndex, out actualSize);
    if (actualVolume != volume || actualIndex != index || actualSize != size) {
      throw new InvalidOperationException("Audit handle identity does not match the expected file");
    }
  }

  private static void Restrict(IntPtr handle) {
    WindowsIdentity identity = WindowsIdentity.GetCurrent();
    SecurityIdentifier user = identity.User;
    SecurityIdentifier system = new SecurityIdentifier("S-1-5-18");
    FileSecurity security = new FileSecurity();
    security.SetOwner(user);
    security.SetAccessRuleProtection(true, false);
    security.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow));
    security.AddAccessRule(new FileSystemAccessRule(system, FileSystemRights.FullControl, AccessControlType.Allow));
    byte[] binary = security.GetSecurityDescriptorBinaryForm();
    IntPtr descriptor = Marshal.AllocHGlobal(binary.Length);
    IntPtr owner = IntPtr.Zero;
    IntPtr dacl = IntPtr.Zero;
    try {
      Marshal.Copy(binary, 0, descriptor, binary.Length);
      bool present;
      bool defaulted;
      Win32(GetSecurityDescriptorOwner(descriptor, out owner, out defaulted), "GetSecurityDescriptorOwner");
      Win32(GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted), "GetSecurityDescriptorDacl");
      if (!present) throw new InvalidOperationException("Audit file security descriptor has no DACL");
      int error = SetSecurityInfo(handle, FileObjectType,
        OwnerSecurityInformation | DaclSecurityInformation | ProtectedDaclSecurityInformation,
        owner, IntPtr.Zero, dacl, IntPtr.Zero);
      if (error != 0) throw new InvalidOperationException("SetSecurityInfo failed: " + error);
    } finally {
      Marshal.FreeHGlobal(descriptor);
    }

    IntPtr actualOwner = IntPtr.Zero;
    IntPtr actualGroup = IntPtr.Zero;
    IntPtr actualDacl = IntPtr.Zero;
    IntPtr actualSacl = IntPtr.Zero;
    IntPtr actualDescriptor = IntPtr.Zero;
    try {
      int error = GetSecurityInfo(handle, FileObjectType,
        OwnerSecurityInformation | DaclSecurityInformation, out actualOwner, out actualGroup,
        out actualDacl, out actualSacl, out actualDescriptor);
      if (error != 0) throw new InvalidOperationException("GetSecurityInfo failed: " + error);
      if (actualDescriptor == IntPtr.Zero) throw new InvalidOperationException("GetSecurityInfo returned no descriptor");
      uint descriptorLength = GetSecurityDescriptorLength(actualDescriptor);
      if (descriptorLength == 0 || descriptorLength > Int32.MaxValue) {
        throw new InvalidOperationException("Audit file security descriptor length is invalid");
      }
      int actualLength = (int)descriptorLength;
      byte[] actualBinary = new byte[actualLength];
      Marshal.Copy(actualDescriptor, actualBinary, 0, actualBinary.Length);
      RawSecurityDescriptor raw = new RawSecurityDescriptor(actualBinary, 0);
      if ((raw.ControlFlags & ControlFlags.DiscretionaryAclPresent) == 0 ||
          (raw.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 ||
          raw.Owner == null || !String.Equals(raw.Owner.Value, user.Value, StringComparison.OrdinalIgnoreCase)) {
        throw new InvalidOperationException("Audit file owner or protected DACL is invalid");
      }
      RawAcl acl = raw.DiscretionaryAcl;
      if (acl == null || acl.Count != 2) throw new InvalidOperationException("Audit file DACL is invalid");
      bool foundUser = false;
      bool foundSystem = false;
      foreach (GenericAce generic in acl) {
        CommonAce ace = generic as CommonAce;
        if (ace == null || ace.AceQualifier != AceQualifier.AccessAllowed ||
            ace.AccessMask != (int)FileSystemRights.FullControl ||
            ace.InheritanceFlags != InheritanceFlags.None || ace.PropagationFlags != PropagationFlags.None) {
          throw new InvalidOperationException("Audit file DACL contains an invalid ACE");
        }
        string sid = ace.SecurityIdentifier.Value;
        if (String.Equals(sid, user.Value, StringComparison.OrdinalIgnoreCase)) foundUser = true;
        if (String.Equals(sid, system.Value, StringComparison.OrdinalIgnoreCase)) foundSystem = true;
      }
      if (!foundUser || !foundSystem) throw new InvalidOperationException("Audit file DACL is incomplete");
    } finally {
      if (actualDescriptor != IntPtr.Zero) LocalFree(actualDescriptor);
    }
  }

  private static byte[] ReadAll(IntPtr handle, long size) {
    if (size < 0 || size > Int32.MaxValue) throw new InvalidOperationException("Audit file is too large");
    byte[] data = new byte[(int)size];
    using (FileStream stream = new FileStream(new SafeFileHandle(handle, false),
        FileAccess.Read, 4096, false)) {
      int offset = 0;
      while (offset < data.Length) {
        int read = stream.Read(data, offset, data.Length - offset);
        if (read == 0) throw new InvalidOperationException("Audit file changed while being read");
        offset += read;
      }
    }
    return data;
  }

  private static void Identity(FileInformation information, out string volume, out string index, out string size) {
    volume = information.VolumeSerialNumber.ToString();
    index = information.Index.ToString();
    size = information.Size.ToString();
  }

  public static byte[] Read(string path, bool restrict, out string volume, out string index, out string size) {
    IntPtr handle = Open(path, GenericRead | (restrict ? ReadControl | WriteOwner | WriteDac : 0), false);
    try {
      FileInformation before = Information(handle);
      Assert(handle, path, false);
      if (restrict) Restrict(handle);
      Assert(handle, path, false);
      if (!SameIdentity(before, Information(handle))) throw new InvalidOperationException("Audit file changed while restricting permissions");
      byte[] data = ReadAll(handle, before.Size);
      if (!SameIdentity(before, Information(handle))) throw new InvalidOperationException("Audit file changed while being read");
      Identity(before, out volume, out index, out size);
      return data;
    } finally {
      CloseHandle(handle);
    }
  }

  public static void Verify(string path, bool restrict, out string volume, out string index, out string size) {
    IntPtr handle = Open(path, restrict ? ReadControl | WriteOwner | WriteDac : 0, false);
    try {
      FileInformation before = Information(handle);
      Assert(handle, path, false);
      if (restrict) Restrict(handle);
      Assert(handle, path, false);
      if (!SameIdentity(before, Information(handle))) throw new InvalidOperationException("Audit file changed while restricting permissions");
      Identity(before, out volume, out index, out size);
    } finally {
      CloseHandle(handle);
    }
  }

  public static void Append(string path, bool restrict, string volume, string index, string size,
    out string resultVolume, out string resultIndex, out string resultSize) {
    IntPtr handle = Open(path, GenericWrite | (restrict ? ReadControl | WriteOwner | WriteDac : 0), false);
    try {
      FileInformation before = Information(handle);
      Assert(handle, path, false);
      Expected(before, volume, index, size);
      if (restrict) {
        Restrict(handle);
        Assert(handle, path, false);
        if (!SameIdentity(before, Information(handle))) {
          throw new InvalidOperationException("Audit file changed while restricting permissions");
        }
      }
      using (FileStream stream = new FileStream(new SafeFileHandle(handle, false),
          FileAccess.Write, 4096, false)) {
        stream.Seek(0, SeekOrigin.End);
        Console.OpenStandardInput().CopyTo(stream);
        stream.Flush(true);
      }
      FileInformation after = Information(handle);
      Assert(handle, path, false);
      if (!SameObject(before, after)) throw new InvalidOperationException("Audit file changed while appending");
      Identity(after, out resultVolume, out resultIndex, out resultSize);
    } finally {
      CloseHandle(handle);
    }
  }

  public static void Truncate(string path, string volume, string index, string size, long length,
    out string resultVolume, out string resultIndex, out string resultSize) {
    IntPtr handle = Open(path, GenericWrite, false);
    try {
      FileInformation before = Information(handle);
      Assert(handle, path, false);
      Expected(before, volume, index, size);
      if (length < 0 || length > before.Size) throw new InvalidOperationException("Audit truncation length is invalid");
      using (FileStream stream = new FileStream(new SafeFileHandle(handle, false),
          FileAccess.Write, 4096, false)) {
        stream.SetLength(length);
        stream.Flush(true);
      }
      FileInformation after = Information(handle);
      Assert(handle, path, false);
      if (!SameObject(before, after) || (ulong)after.Size != (ulong)length) {
        throw new InvalidOperationException("Audit file changed while truncating");
      }
      Identity(after, out resultVolume, out resultIndex, out resultSize);
    } finally {
      CloseHandle(handle);
    }
  }

  public static void FlushDirectory(string path) {
    IntPtr handle = Open(path, GenericWrite, true);
    try {
      Assert(handle, path, true);
      Win32(FlushFileBuffers(handle), "FlushFileBuffers");
    } finally {
      CloseHandle(handle);
    }
  }

  public static void Delete(string path, out string volume, out string index, out string size) {
    IntPtr handle = Open(path, DeleteAccess, false);
    try {
      FileInformation before = Information(handle);
      Assert(handle, path, false);
      FileDisposition disposition = new FileDisposition();
      disposition.Delete = 1;
      Win32(SetFileInformationByHandle(handle, FileDispositionInfo, ref disposition,
        (uint)Marshal.SizeOf(typeof(FileDisposition))), "SetFileInformationByHandle");
      Identity(before, out volume, out index, out size);
    } finally {
      CloseHandle(handle);
    }
    FlushDirectory(Path.GetDirectoryName(path));
  }

  public static string ProcessStart(uint processId) {
    if (processId == 0) throw new ArgumentException("Invalid audit process identity");
    IntPtr handle = OpenProcess(ProcessQueryLimitedInformation, false, processId);
    if (handle == new IntPtr(-1)) {
      throw new InvalidOperationException("OpenProcess failed: " + Marshal.GetLastWin32Error());
    }
    try {
      FileTime creation;
      FileTime exit;
      FileTime kernel;
      FileTime user;
      Win32(GetProcessTimes(handle, out creation, out exit, out kernel, out user), "GetProcessTimes");
      ulong ticks = ((ulong)creation.High << 32) | creation.Low;
      if (ticks == 0) throw new InvalidOperationException("Audit process creation time is unavailable");
      return ticks.ToString();
    } finally {
      CloseHandle(handle);
    }
  }

  public static int Main(string[] args) {
    try {
      if (args.Length == 2 && args[0] == "process-start") {
        uint processId;
        if (!UInt32.TryParse(args[1], out processId)) throw new ArgumentException("Invalid audit process identity");
        Console.Out.Write("{\"start\":\"" + ProcessStart(processId) + "\"}");
        return 0;
      }
      if (args.Length < 3) throw new ArgumentException("Invalid audit handle arguments");
      string action = args[0];
      string path = args[1];
      string volume = "";
      string index = "";
      string size = "";
      if (action == "append") {
        if (args.Length != 6 || (args[2] != "0" && args[2] != "1")) {
          throw new ArgumentException("Invalid audit append arguments");
        }
        Append(path, args[2] == "1", args[3], args[4], args[5], out volume, out index, out size);
        Console.Out.Write("{\"volume\":\"" + volume + "\",\"index\":\"" + index + "\",\"size\":\"" + size + "\"}");
      } else if (action == "truncate") {
        if (args.Length != 6) throw new ArgumentException("Invalid audit truncate arguments");
        Truncate(path, args[2], args[3], args[4], Int64.Parse(args[5]), out volume, out index, out size);
        Console.Out.Write("{\"volume\":\"" + volume + "\",\"index\":\"" + index + "\",\"size\":\"" + size + "\"}");
      } else {
        if (args.Length != 3 || (args[2] != "0" && args[2] != "1")) {
          throw new ArgumentException("Invalid audit handle arguments");
        }
        bool restrict = args[2] == "1";
        if (action == "read") {
          byte[] data = Read(path, restrict, out volume, out index, out size);
          Console.Out.Write("{\"data\":\"" + Convert.ToBase64String(data) +
            "\",\"volume\":\"" + volume + "\",\"index\":\"" + index + "\",\"size\":\"" + size + "\"}");
        } else if (action == "verify") {
          Verify(path, restrict, out volume, out index, out size);
          Console.Out.Write("{\"volume\":\"" + volume + "\",\"index\":\"" + index + "\",\"size\":\"" + size + "\"}");
        } else if (action == "delete") {
          Delete(path, out volume, out index, out size);
          Console.Out.Write("{\"volume\":\"" + volume + "\",\"index\":\"" + index + "\",\"size\":\"" + size + "\"}");
        } else if (action == "flush-directory") {
          FlushDirectory(path);
          Console.Out.Write("{}");
        } else {
          throw new ArgumentException("Unknown audit handle action");
        }
      }
      return 0;
    } catch (Exception error) {
      Console.Error.Write(error.Message);
      return 1;
    }
  }
}
`;

interface WindowsAuditHandleResult {
  volume: string;
  index: string;
  size: string;
  data?: string;
  start?: string;
}

let windowsAuditHandleExecutable: string | undefined;
let windowsAuditHandleTempDir: string | undefined;

function ensureWindowsAuditHandleExecutable(): string {
  if (windowsAuditHandleExecutable !== undefined) return windowsAuditHandleExecutable;
  const tempDir = fs.mkdtempSync(path.join(os.homedir(), ".dirgha-audit-handle-"));
  const executable = path.join(tempDir, "DirghaAuditHandle.exe");
  const sourceFile = path.join(tempDir, "DirghaAuditHandle.cs");
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const framework = process.arch === "ia32" ? "Framework" : "Framework64";
  const compiler = path.join(systemRoot, "Microsoft.NET", framework, "v4.0.30319", "csc.exe");
  try {
    restrictDirectoryPermissionsSync(tempDir);
    fs.writeFileSync(sourceFile, WINDOWS_AUDIT_HANDLE_SOURCE, { encoding: "utf8", mode: 0o600, flag: "wx" });
    execFileSync(
      compiler,
      [
        "/nologo",
        "/target:exe",
        "/utf8output",
        "/optimize+",
        "/warnaserror-",
        "/reference:System.dll",
        "/reference:System.Core.dll",
        `/out:${executable}`,
        sourceFile,
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        cwd: tempDir,
        env: { ...process.env, TEMP: tempDir, TMP: tempDir },
      },
    );
    fs.rmSync(sourceFile, { force: true });
    if (!fs.existsSync(executable)) throw new Error("Windows audit handle compiler produced no executable");
  } catch (error) {
    let detail = error instanceof Error ? error.message : String(error);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (cleanupError) {
      detail += `; temporary directory cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
    }
    throw new Error(`Cannot compile the Windows audit handle helper: ${detail}`, { cause: error });
  }
  windowsAuditHandleTempDir = tempDir;
  windowsAuditHandleExecutable = executable;
  process.once("exit", () => {
    if (windowsAuditHandleTempDir !== undefined) {
      try { fs.rmSync(windowsAuditHandleTempDir, { recursive: true, force: true }); } catch {}
    }
  });
  return executable;
}

function auditIdentityParts(identity: string): { volume: string; index: string; size: string } {
  const match = /^([0-9]+):([0-9]+):([0-9]+):[0-9]+:[0-9]+$/.exec(identity);
  if (!match) throw new Error("Audit file identity is invalid");
  return { volume: match[1], index: match[2], size: match[3] };
}

function windowsAuditHandle(
  action: "read" | "verify" | "delete" | "flush-directory" | "append" | "truncate" | "process-start",
  file: string,
  restrict = false,
  expectedIdentity?: string,
  input?: Buffer,
  truncateLength?: number,
): WindowsAuditHandleResult {
  const approvedFile = action === "process-start" ? file : path.resolve(file);
  const expected = expectedIdentity === undefined ? undefined : auditIdentityParts(expectedIdentity);
  const args = action === "append"
    ? [action, approvedFile, restrict ? "1" : "0", expected?.volume ?? "", expected?.index ?? "", expected?.size ?? ""]
    : action === "truncate"
    ? [action, approvedFile, expected?.volume ?? "", expected?.index ?? "", expected?.size ?? "", String(truncateLength ?? -1)]
    : action === "process-start"
    ? [action, approvedFile]
    : [action, approvedFile, restrict ? "1" : "0"];
  let maxBuffer = 1024 * 1024;
  if (action === "read") {
    try { maxBuffer = Math.max(maxBuffer, fs.statSync(approvedFile).size * 2 + 4096); } catch {}
  }
  let output: string;
  try {
    output = execFileSync(
      ensureWindowsAuditHandleExecutable(),
      args,
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        cwd: windowsAuditHandleTempDir,
        input,
        maxBuffer,
      },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // A directory junction cannot be opened with file-read semantics, so the
    // OS rejects it before the handle's own reparse check. Name the condition
    // here as well so callers can distinguish a reparse attack from I/O noise.
    let reparsePoint = false;
    if (action !== "process-start") {
      try { reparsePoint = fs.lstatSync(approvedFile).isSymbolicLink(); } catch {}
    }
    const wrapped = new Error(
      reparsePoint
        ? `Audit pathname resolves to a reparse point: ${approvedFile} (${detail})`
        : action === "process-start"
          ? `Cannot determine Windows audit process identity for ${file}: ${detail}`
          : `Cannot ${action} audit file through a verified Windows handle at ${approvedFile}: ${detail}`,
      { cause: error },
    ) as NodeJS.ErrnoException;
    if (!reparsePoint && action !== "process-start" && /\bCreateFileW failed: 2\b/.test(detail)) wrapped.code = "ENOENT";
    throw wrapped;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    throw new Error(`Windows audit handle returned invalid output for ${approvedFile}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Windows audit handle returned an invalid result for ${approvedFile}`);
  }
  const result = parsed as Record<string, unknown>;
  const expectedKeys = action === "read"
    ? "data,index,size,volume"
    : action === "flush-directory" ? ""
    : action === "process-start" ? "start" : "index,size,volume";
  const numericKeys = action === "process-start" ? ["start"] : ["volume", "index", "size"];
  if (Object.keys(result).sort().join(",") !== expectedKeys ||
      (expectedKeys && numericKeys.some((key) =>
        typeof result[key] !== "string" || !/^(0|[1-9][0-9]*)$/.test(result[key] as string))) ||
      (action === "read" && (typeof result.data !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(result.data)))) {
    throw new Error(`Windows audit handle returned an invalid result for ${approvedFile}`);
  }
  return result as unknown as WindowsAuditHandleResult;
}

function windowsAuditAppend(file: string, identity: string, contents: Buffer, restrict: boolean): string {
  const result = windowsAuditHandle("append", file, restrict, identity, contents);
  return assertWindowsAuditHandleIdentity(file, result);
}

function windowsAuditTruncate(file: string, identity: string, length: number): string {
  const result = windowsAuditHandle("truncate", file, false, identity, undefined, length);
  return assertWindowsAuditHandleIdentity(file, result);
}

function flushAuditDirectoryWindows(dir: string): void {
  windowsAuditHandle("flush-directory", dir);
}

function assertWindowsAuditHandleIdentity(file: string, result: WindowsAuditHandleResult): string {
  const approvedFile = path.resolve(file);
  const pathStat = fs.lstatSync(approvedFile);
  if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
    throw new Error(`Audit file is not a regular non-reparse file: ${approvedFile}`);
  }
  const stat = fs.statSync(approvedFile, { bigint: true });
  if (stat.dev.toString() !== result.volume || stat.ino.toString() !== result.index || stat.size.toString() !== result.size) {
    throw new Error(`Audit file changed after verified Windows handle access: ${approvedFile}`);
  }
  return statIdentity(stat);
}

function auditReadFlags(): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
}

function assertOpenedAuditFile(fd: number, file: string): string {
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

function verifyAuditFile(file: string, label: string, restrict: boolean): string {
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

function readVerifiedAuditFile(file: string, label: string, restrict: boolean): { raw: Buffer; identity: string } {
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

function deleteVerifiedAuditFile(file: string, label: string): void {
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

function restrictPrivateFileOnce(file: string): string {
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

function restrictAuditPathsSync(paths: readonly string[], directories: readonly string[] = []): void {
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

function prepareWorkspaceAuditLock(cwd: string): string {
  const dataDir = workspaceAuditPath(cwd, ["data"]);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  workspaceAuditPath(cwd, ["data"]);
  restrictAuditDirectoriesOnce([
    { dir: dataDir, cache: hardenedAuditDataDirs, label: "data" },
  ]);
  return path.join(dataDir, "gateway_audit.lock");
}

let auditCurrentProcessStartIdentity: string | undefined;

function auditProcessStartIdentity(pid: number = process.pid): string {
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

function writeWorkspaceAuditLockOwner(fd: number): void {
  const start = Buffer.from(auditProcessStartIdentity()).toString("base64");
  const token = crypto.randomBytes(16).toString("hex");
  writeAllSync(fd, `dirgha-gateway-audit-lock-v1\n${process.pid}\n${start}\n${token}\n`);
  fs.fsyncSync(fd);
}

function createAuditLockFile(lockPath: string): number {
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

function auditProcessIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    // EPERM and unknown failures are not evidence that a writer is dead.
    return true;
  }
}

function recoverStaleWorkspaceAuditLock(lockPath: string): "recovered" | "active" | "absent" {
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

function acquireWorkspaceAuditLock(lockPath: string): number {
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

function releaseAuditLock(lockPath: string, lockFd: number, identity: string): void {
  fs.closeSync(lockFd);
  if (!pathEntryExists(lockPath) || identityWithoutChangeTime(fileIdentity(lockPath)) !== identityWithoutChangeTime(identity)) {
    throw new Error(`Audit lock changed before release: ${lockPath}`);
  }
  fs.unlinkSync(lockPath);
}

function releaseWorkspaceAuditLock(lockPath: string, lockFd: number, identity: string): void {
  releaseAuditLock(lockPath, lockFd, identity);
  const dir = path.dirname(lockPath);
  hardenedAuditDataDirs.set(dir, auditTrustDirectoryIdentity(dir));
}

function withWorkspaceAuditLock<T>(cwd: string, operation: () => T): T {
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

async function withWorkspaceAuditLockAsync<T>(cwd: string, operation: () => T): Promise<T> {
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

function persistAuditTrustAnchor(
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

interface AuditTip {
  hashVersion: 2;
  index: number;
  hash: string;
  ed25519_sig_hex: string;
}

interface AuditAppendIntent {
  version: 1;
  workspaceId: string;
  workspace: string;
  publicKeyHex: string;
  baseTip: AuditTip | null;
  record: S2LedgerEntry;
  recordTip: AuditTip;
  ed25519_sig_hex: string;
}

function auditTipMaterial(tip: Pick<AuditTip, "hashVersion" | "index" | "hash">): string {
  return JSON.stringify(["dirgha-gateway-audit-tip-v2", tip.hashVersion, tip.index, tip.hash]);
}

function createAuditTip(index: number, hash: string, keyPair: AuditKeyPair): AuditTip {
  const tip: Pick<AuditTip, "hashVersion" | "index" | "hash"> = { hashVersion: 2, index, hash };
  return {
    ...tip,
    ed25519_sig_hex: crypto.sign(null, Buffer.from(auditTipMaterial(tip)), keyPair.privateKey).toString("hex"),
  };
}

function validateAuditTip(value: unknown, trustedPubKeyHex: string, label: string): AuditTip {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const tip = value as Record<string, unknown>;
  if (
    Object.keys(tip).join(",") !== "hashVersion,index,hash,ed25519_sig_hex" ||
    tip.hashVersion !== AUDIT_HASH_VERSION ||
    !Number.isSafeInteger(tip.index) ||
    (tip.index as number) < 1 ||
    typeof tip.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(tip.hash) ||
    typeof tip.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(tip.ed25519_sig_hex)
  ) {
    throw new Error(`${label} is invalid`);
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(trustedPubKeyHex, "hex"),
    ]),
    format: "der",
    type: "spki",
  });
  if (!crypto.verify(
    null,
    Buffer.from(auditTipMaterial({ hashVersion: AUDIT_HASH_VERSION, index: tip.index as number, hash: tip.hash })),
    publicKey,
    Buffer.from(tip.ed25519_sig_hex, "hex"),
  )) {
    throw new Error(`${label} signature is invalid`);
  }
  return tip as unknown as AuditTip;
}

function parseAuditTip(raw: string, trustedPubKeyHex: string, label: string): AuditTip {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is invalid`, { cause: error });
  }
  const tip = validateAuditTip(parsed, trustedPubKeyHex, label);
  if (JSON.stringify(tip) !== raw) throw new Error(`${label} is not canonical JSON`);
  return tip;
}

function readAuditTip(cwd: string, trustedPubKeyHex: string): AuditTip | undefined {
  assertAuditWorkspaceBinding(cwd);
  const { tipPath } = prepareAuditTrustDirectory(cwd);
  if (!fs.existsSync(tipPath)) return undefined;
  const { raw } = readVerifiedAuditFile(tipPath, "Audit tip", true);
  return parseAuditTip(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    trustedPubKeyHex,
    "Audit tip",
  );
}

function readAuditHighwater(cwd: string, trustedPubKeyHex: string): AuditTip | undefined {
  assertAuditWorkspaceBinding(cwd);
  const { highwaterPath } = prepareAuditTrustDirectory(cwd);
  if (!fs.existsSync(highwaterPath)) return undefined;
  const { raw } = readVerifiedAuditFile(highwaterPath, "Audit high-water tip", true);
  return parseAuditTip(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    trustedPubKeyHex,
    "Audit high-water tip",
  );
}

function commitAuditTip(cwd: string, tip: AuditTip): void {
  assertAuditWorkspaceBinding(cwd);
  const trust = prepareAuditTrustDirectory(cwd);
  writePrivateFileSync(trust.tipPath, JSON.stringify(tip));
  const tipIdentity = restrictPrivateFileOnce(trust.tipPath);
  restrictedAuditFiles.set(trust.tipPath, tipIdentity);
  writePrivateFileSync(trust.highwaterPath, JSON.stringify(tip));
  const highwaterIdentity = restrictPrivateFileOnce(trust.highwaterPath);
  restrictedAuditFiles.set(trust.highwaterPath, highwaterIdentity);
  syncDirectory(trust.dir);
  const home = fs.realpathSync.native(os.homedir());
  for (const published of [trust.tipPath, trust.highwaterPath]) {
    assertNoLinkedSegments(home, [".dirgha", "audit-trust", path.basename(published)]);
  }
  hardenedAuditTrustDirs.set(trust.dir, auditTrustDirectoryIdentity(trust.dir));
}

function auditAppendIntentPath(cwd: string): string {
  return workspaceAuditPath(cwd, ["data", AUDIT_APPEND_INTENT_FILE]);
}

function auditAppendIntentMaterial(intent: Omit<AuditAppendIntent, "ed25519_sig_hex">): string {
  return JSON.stringify([
    "dirgha-gateway-audit-append-intent-v1",
    intent.version,
    intent.workspaceId,
    intent.workspace,
    intent.publicKeyHex,
    intent.baseTip,
    intent.record,
    intent.recordTip,
  ]);
}

function persistAuditAppendIntent(cwd: string, intent: AuditAppendIntent): string {
  const intentPath = auditAppendIntentPath(cwd);
  if (pathEntryExists(intentPath)) throw new Error("Audit append intent already exists");
  writePrivateFileSync(intentPath, JSON.stringify(intent));
  const identity = restrictPrivateFileOnce(intentPath);
  restrictedAuditFiles.set(intentPath, identity);
  syncDirectory(path.dirname(intentPath));
  if (fileIdentity(intentPath) !== identity) throw new Error("Audit append intent changed during durable publication");
  return identity;
}

function cleanupAuditAppendIntent(cwd: string, expectedIdentity: string): void {
  const intentPath = auditAppendIntentPath(cwd);
  if (fileIdentity(intentPath) !== expectedIdentity) throw new Error("Audit append intent changed before cleanup");
  deleteVerifiedAuditFile(intentPath, "Audit append intent");
  restrictedAuditFiles.delete(intentPath);
  hardenedAuditFilePermissions.delete(intentPath);
}

interface LedgerHashFields {
  index: number;
  timestamp: string;
  tool: string;
  action: string;
  target: string;
  verdict: string;
  reason: string;
  prevHash: string;
}

function computeLedgerHash(fields: LedgerHashFields): string {
  const material = JSON.stringify([
    "dirgha-gateway-audit-v2",
    AUDIT_HASH_VERSION,
    fields.index,
    fields.timestamp,
    fields.tool,
    fields.action,
    fields.target,
    fields.verdict,
    fields.reason,
    fields.prevHash,
  ]);
  return crypto.createHash("sha256").update(material).digest("hex");
}

/**
 * Derives or loads the workspace Ed25519 signing keypair and binds it to an external trust anchor.
 */
export function getOrCreateAuditKeyPair(cwd: string = process.cwd()): AuditKeyPair {
  return withWorkspaceAuditLock(cwd, () => getOrCreateAuditKeyPairUnlocked(cwd));
}

function decodeAuditSeed(raw: Uint8Array, label: string, file: string): Buffer {
  const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error(`Invalid ${label} at ${file}`);
  return Buffer.from(value, "hex");
}

function readAuditSeed(file: string, label: string): Buffer {
  const { raw } = readVerifiedAuditFile(file, label, true);
  return decodeAuditSeed(raw, label, file);
}

function getOrCreateAuditKeyPairUnlocked(cwd: string): AuditKeyPair {
  const workspace = canonicalWorkspace(cwd);
  const keysDir = workspaceAuditPath(cwd, ["data", "keys"]);
  const pubPath = workspaceAuditPath(cwd, ["data", "keys", "lokahi_ed25519.pub"]);
  const keyStore = prepareAuditKeyDirectory(cwd);
  const keyPath = keyStore.keyPath;
  const cached = auditKeyPairs.get(workspace);
  if (cached) {
    const keyIdentity = verifyAuditFile(keyPath, "Audit signing key", true);
    const publicIdentity = verifyAuditFile(pubPath, "Audit public key", true);
    if (cached.keyPath === keyPath && keyIdentity === cached.keyIdentity && publicIdentity === cached.publicIdentity) {
      cached.keyIdentity = keyIdentity;
      cached.publicIdentity = publicIdentity;
      persistAuditTrustAnchor(cwd, cached.keyPair.pubKeyHex, [pubPath]);
      return cached.keyPair;
    }
    auditKeyPairs.delete(workspace);
  }

  prepareAuditTrustDirectory(cwd);
  const workspaceId = ensureAuditWorkspaceId(cwd);
  const legacyKeyPath = workspaceAuditPath(cwd, ["data", "keys", "lokahi_ed25519.key"]);
  const legacyExists = fs.existsSync(legacyKeyPath);
  const legacySeed = legacyExists ? readAuditSeed(legacyKeyPath, "legacy audit signing key") : undefined;
  const keyExists = fs.existsSync(keyPath);
  const pubExists = fs.existsSync(pubPath);
  if (pubExists && !keyExists && !legacySeed) {
    throw new Error(`Audit private signing key is missing for the public key at ${pubPath}`);
  }
  const expectedWorkspaceId = crypto.createHash("sha256").update(workspace).digest("hex");
  const bindingPath = auditWorkspaceBindingPath(cwd, workspaceId);
  const bindingExists = pathEntryExists(bindingPath);
  let replaceBinding = false;
  let expectedBinding: string | undefined;
  if (bindingExists) {
    const { raw } = readVerifiedAuditFile(bindingPath, "Audit workspace binding", true);
    expectedBinding = raw.toString("utf8");
    const bound = expectedBinding;
    if (comparablePath(bound) !== comparablePath(workspace)) {
      if (workspaceId === expectedWorkspaceId) throw new Error("Audit workspace identity is already bound to another canonical path");
      if (!keyExists) throw new Error("External audit signing key is missing for a relocated workspace identity");
      if (!pubExists) throw new Error("Workspace audit public key is missing for a relocated workspace identity");
      if (!path.isAbsolute(bound)) throw new Error("Audit workspace binding must contain an absolute canonical path");
      if (pathEntryExists(bound)) throw new Error("Audit workspace identity is already bound to an existing workspace path");
      replaceBinding = true;
    }
  } else if (workspaceId !== expectedWorkspaceId) {
    throw new Error("External audit workspace binding is missing for a noncanonical identity");
  }
  let seed = legacySeed ?? (keyExists ? Buffer.alloc(0) : crypto.randomBytes(32));
  let keyIdentity: string;
  if (keyExists) {
    const loaded = readVerifiedAuditFile(keyPath, "audit signing key", true);
    seed = decodeAuditSeed(loaded.raw, "audit signing key", keyPath);
    keyIdentity = loaded.identity;
  } else {
    const keyFd = fs.openSync(keyPath, "wx", 0o600);
    try {
      writeAllSync(keyFd, seed.toString("hex"));
      fs.fsyncSync(keyFd);
      keyIdentity = restrictPrivateFileOnce(keyPath);
      if (fileIdentity(keyFd) !== keyIdentity) throw new Error(`Audit signing key changed while creating: ${keyPath}`);
    } finally {
      fs.closeSync(keyFd);
    }
  }
  if (legacySeed && !seed.equals(legacySeed)) {
    throw new Error("Legacy and external audit signing keys do not match");
  }
  syncDirectory(keyStore.dir);

  // RFC 8410 prefix for Ed25519 private key in PKCS8 DER
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const pkcs8Der = Buffer.concat([pkcs8Prefix, seed] as unknown as Uint8Array[]);
  const privateKey = crypto.createPrivateKey({ key: pkcs8Der as unknown as Buffer, format: "der", type: "pkcs8" });
  const publicKey = crypto.createPublicKey(privateKey);
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const rawPub = pubDer.subarray(pubDer.length - 32);
  const pubKeyHex = rawPub.toString("hex");

  let publicIdentity: string;
  if (pubExists) {
    const loaded = readVerifiedAuditFile(pubPath, "Audit public key", true);
    if (loaded.raw.toString("utf-8").trim() !== pubKeyHex) {
      throw new Error(`Audit public key does not match the private key at ${pubPath}`);
    }
    publicIdentity = loaded.identity;
  } else {
    const pubFd = fs.openSync(pubPath, "wx", 0o600);
    try {
      writeAllSync(pubFd, pubKeyHex);
      fs.fsyncSync(pubFd);
    } finally {
      fs.closeSync(pubFd);
    }
    publicIdentity = restrictPrivateFileOnce(pubPath);
    syncDirectory(keysDir);
  }

  const keyPair = { privateKey, publicKey, pubKeyHex };
  if (!bindingExists || replaceBinding) {
    commitAuditWorkspaceBinding(cwd, workspaceId, replaceBinding, expectedBinding);
  }
  persistAuditTrustAnchor(cwd, pubKeyHex, [pubPath]);
  if (legacyExists) deleteVerifiedAuditFile(legacyKeyPath, "legacy audit signing key");
  hardenedAuditWorkspaceKeyDirs.set(keysDir, auditTrustDirectoryIdentity(keysDir));
  hardenedAuditKeyDirs.set(keyStore.dir, auditTrustDirectoryIdentity(keyStore.dir));
  auditKeyPairs.set(workspace, { keyPair, keyPath, keyIdentity, publicIdentity });
  return keyPair;
}

const policyEngines = new Map<string, PolicyEngine>();
const GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

interface LedgerState {
  index: number;
  lastBlockHash: string;
  identity?: string;
}

interface LedgerInspection {
  valid: boolean;
  entriesVerified: number;
  error?: string;
  hashes: string[];
  state: LedgerState;
  missing?: boolean;
  raw?: Buffer;
}

const LEDGER_FIELDS = [
  "hashVersion", "index", "timestamp", "tool", "action", "target", "verdict",
  "reason", "prevHash", "hash", "ed25519_pubkey_hex", "ed25519_sig_hex",
];

function validateLedgerRecord(
  value: unknown,
  expectedIndex: number,
  expectedPrev: string,
  trustedKey: string,
  publicKey: crypto.KeyObject,
): S2LedgerEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  const entry = value as Record<string, unknown>;
  if (
    Object.keys(entry).join(",") !== LEDGER_FIELDS.join(",") ||
    entry.hashVersion !== AUDIT_HASH_VERSION ||
    !Number.isSafeInteger(entry.index) ||
    entry.index !== expectedIndex ||
    !["ALLOW", "ESCALATE", "REFUSE"].includes(entry.verdict as string) ||
    ["timestamp", "tool", "action", "target", "verdict", "reason", "prevHash", "hash"]
      .some((field) => typeof entry[field] !== "string") ||
    !/^[a-f0-9]{64}$/.test(entry.hash as string) ||
    !/^[a-f0-9]{64}$/.test(entry.prevHash as string) ||
    entry.prevHash !== expectedPrev ||
    entry.ed25519_pubkey_hex !== trustedKey ||
    typeof entry.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(entry.ed25519_sig_hex)
  ) {
    throw new Error("invalid record");
  }
  const computedHash = computeLedgerHash({
    index: entry.index as number,
    timestamp: entry.timestamp as string,
    tool: entry.tool as string,
    action: entry.action as string,
    target: entry.target as string,
    verdict: entry.verdict as string,
    reason: entry.reason as string,
    prevHash: entry.prevHash as string,
  });
  if (computedHash !== entry.hash) throw new Error("Hash mismatch");
  if (!crypto.verify(null, Buffer.from(entry.hash), publicKey, Buffer.from(entry.ed25519_sig_hex, "hex"))) {
    throw new Error("Ed25519 signature invalid");
  }
  return entry as unknown as S2LedgerEntry;
}

function inspectAuditLedgerBytes(
  bytes: Buffer,
  trustedPubKeyHex?: string,
  identity?: string,
): LedgerInspection {
  const state: LedgerState = { index: 0, lastBlockHash: GENESIS_HASH };
  if (identity !== undefined) state.identity = identity;
  const result: LedgerInspection = { valid: true, entriesVerified: 0, hashes: [], state, raw: bytes };
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    result.valid = false;
    result.error = `Cannot read audit ledger: ${error instanceof Error ? error.message : "read error"}`;
    return result;
  }
  if (raw.length === 0) return result;
  if (!raw.endsWith("\n")) {
    result.valid = false;
    result.error = "Audit ledger must end with a newline";
    return result;
  }
  const lines = raw.slice(0, -1).split("\n");
  if (lines.length > 0 && !trustedPubKeyHex) {
    result.valid = false;
    result.error = "A trusted Ed25519 public key is required";
    return result;
  }
  const trustedKey = trustedPubKeyHex?.toLowerCase();
  const publicKey = trustedKey
    ? crypto.createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(trustedKey, "hex")]),
        format: "der",
        type: "spki",
      })
    : undefined;
  let expectedPrev = GENESIS_HASH;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    try {
      if (!line) throw new Error("empty line");
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      if (JSON.stringify(parsed) !== line) throw new Error("invalid record: not canonical JSON");
      if (!publicKey) throw new Error("Ed25519 signature invalid");
      const entry = validateLedgerRecord(parsed, i + 1, expectedPrev, trustedKey as string, publicKey);
      expectedPrev = entry.hash;
      result.hashes.push(expectedPrev);
      result.entriesVerified = i + 1;
    } catch (error) {
      result.valid = false;
      result.error = `Invalid audit ledger record at line ${i + 1}: ${error instanceof Error ? error.message : "invalid record"}`;
      return result;
    }
  }
  state.index = result.entriesVerified;
  state.lastBlockHash = expectedPrev;
  return result;
}

function inspectGatewayAuditLedger(filePath: string, trustedPubKeyHex?: string): LedgerInspection {
  try {
    const { raw, identity } = readVerifiedAuditFile(filePath, "Audit ledger", false);
    return inspectAuditLedgerBytes(raw, trustedPubKeyHex, identity);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { valid: true, entriesVerified: 0, hashes: [], state: { index: 0, lastBlockHash: GENESIS_HASH }, missing: true, raw: Buffer.alloc(0) };
    }
    return {
      valid: false,
      entriesVerified: 0,
      hashes: [],
      state: { index: 0, lastBlockHash: GENESIS_HASH },
      error: `Cannot read audit ledger: ${error instanceof Error ? error.message : "read error"}`,
    };
  }
}

function ledgerRollbackError(
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  highwater?: AuditTip,
): string | undefined {
  if (!tip && inspection.entriesVerified > 0) {
    return "Audit ledger is missing its committed signed tip";
  }
  if (
    tip &&
    (inspection.entriesVerified !== tip.index || inspection.hashes[tip.index - 1] !== tip.hash)
  ) {
    return "Audit ledger was deleted, rolled back, or advanced without a committed tip";
  }
  if (highwater && (!tip || tip.index < highwater.index ||
      (tip.index === highwater.index && tip.hash !== highwater.hash))) {
    return "Audit ledger is rolled back behind its signed high-water tip";
  }
  return undefined;
}

function auditTipsEqual(left: AuditTip | undefined, right: AuditTip | null | undefined): boolean {
  if (right === null || right === undefined) return left === undefined;
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

function ledgerEndsAt(inspection: LedgerInspection, index: number, hash: string): boolean {
  if (index === 0) return inspection.entriesVerified === 0 && inspection.hashes.length === 0;
  return inspection.entriesVerified === index && inspection.hashes[index - 1] === hash;
}

function readAuditAppendIntent(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
): { intent: AuditAppendIntent; identity: string } | undefined {
  const intentPath = auditAppendIntentPath(cwd);
  if (!pathEntryExists(intentPath)) return undefined;
  const { raw, identity } = readVerifiedAuditFile(intentPath, "Audit append intent", true);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch (error) {
    throw new Error("Audit append intent is malformed", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Audit append intent is malformed");
  }
  const value = parsed as Record<string, unknown>;
  if (
    Object.keys(value).join(",") !== "version,workspaceId,workspace,publicKeyHex,baseTip,record,recordTip,ed25519_sig_hex" ||
    value.version !== 1 ||
    typeof value.workspaceId !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.workspaceId) ||
    typeof value.workspace !== "string" ||
    typeof value.publicKeyHex !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.publicKeyHex) ||
    typeof value.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(value.ed25519_sig_hex) ||
    JSON.stringify(value) !== new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  ) {
    throw new Error("Audit append intent has an invalid schema or noncanonical bytes");
  }
  const { ed25519_sig_hex: _signature, ...unsigned } = value;
  const trustedKey = normalizeAuditPublicKey(keyPair.pubKeyHex, "Audit signing key");
  if (value.publicKeyHex !== trustedKey) throw new Error("Audit append intent signing key is not trusted");
  if (!crypto.verify(
    null,
    Buffer.from(auditAppendIntentMaterial(unsigned as unknown as Omit<AuditAppendIntent, "ed25519_sig_hex">)),
    keyPair.publicKey,
    Buffer.from(value.ed25519_sig_hex, "hex"),
  )) {
    throw new Error("Audit append intent signature is invalid");
  }

  assertAuditWorkspaceBinding(cwd);
  if (value.workspaceId !== auditWorkspaceId(cwd) || value.workspace !== canonicalWorkspace(cwd)) {
    throw new Error("Audit append intent workspace identity or binding does not match");
  }
  const baseTip = value.baseTip === null
    ? null
    : validateAuditTip(value.baseTip, trustedKey, "Audit append intent base tip");
  if (baseTip === null && (typeof value.record !== "object" || value.record === null ||
      (value.record as Record<string, unknown>).index !== 1)) {
    throw new Error("Audit append intent has an invalid genesis base");
  }
  const recordTip = validateAuditTip(value.recordTip, trustedKey, "Audit append intent record tip");
  const record = validateLedgerRecord(
    value.record,
    (baseTip?.index ?? 0) + 1,
    baseTip?.hash ?? GENESIS_HASH,
    trustedKey,
    keyPair.publicKey,
  );
  if (recordTip.index !== record.index || recordTip.hash !== record.hash) {
    throw new Error("Audit append intent record tip does not match its record");
  }
  return { intent: value as unknown as AuditAppendIntent, identity };
}

function truncateAuditLedger(file: string, identity: string, length: number): string {
  if (process.platform === "win32") return windowsAuditTruncate(file, identity, length);
  const fd = fs.openSync(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const openedIdentity = assertOpenedAuditFile(fd, file);
    if (openedIdentity !== identity) throw new Error("Audit ledger changed before partial-write recovery");
    fs.ftruncateSync(fd, length);
    fs.fsyncSync(fd);
    const truncatedIdentity = fileIdentity(fd);
    if (fileIdentity(file) !== truncatedIdentity) throw new Error("Audit ledger changed while truncating a partial append");
    return truncatedIdentity;
  } finally {
    fs.closeSync(fd);
  }
}

function appendAuditRecord(
  auditFile: string,
  inspection: LedgerInspection,
  record: S2LedgerEntry,
): void {
  const createLedger = !inspection.state.identity;
  const contents = Buffer.from(`${JSON.stringify(record)}\n`);
  let appendedIdentity: string;
  if (process.platform === "win32") {
    let expectedIdentity = inspection.state.identity;
    if (createLedger) {
      const fd = fs.openSync(auditFile, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        expectedIdentity = fileIdentity(fd);
        if (fs.fstatSync(fd).size !== 0) throw new Error("Audit ledger changed after intent validation");
      } finally {
        fs.closeSync(fd);
      }
    }
    if (!expectedIdentity) throw new Error("Audit ledger changed after intent validation");
    const restrict = createLedger ||
      hardenedAuditFilePermissions.get(auditFile) !== filePermissionIdentity(expectedIdentity);
    appendedIdentity = windowsAuditAppend(auditFile, expectedIdentity, contents, restrict);
  } else {
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        auditFile,
        constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) |
          (createLedger ? constants.O_CREAT | constants.O_EXCL : 0),
        0o600,
      );
      const openedIdentity = assertOpenedAuditFile(fd, auditFile);
      if (createLedger ? fs.fstatSync(fd).size !== 0 : openedIdentity !== inspection.state.identity) {
        throw new Error("Audit ledger changed after intent validation");
      }
      let identity = openedIdentity;
      if (hardenedAuditFilePermissions.get(auditFile) !== filePermissionIdentity(identity)) {
        fs.fchmodSync(fd, 0o600);
        identity = fileIdentity(fd);
        if (fileIdentity(auditFile) !== identity) throw new Error("Audit ledger changed while restricting permissions");
      }
      writeAllSync(fd, contents);
      fs.fsyncSync(fd);
      appendedIdentity = fileIdentity(fd);
      if (fileIdentity(auditFile) !== appendedIdentity) throw new Error("Audit ledger changed while appending");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  restrictedAuditFiles.set(auditFile, appendedIdentity);
  hardenedAuditFilePermissions.set(auditFile, filePermissionIdentity(appendedIdentity));
  inspection.state.identity = appendedIdentity;
  inspection.hashes.push(record.hash);
  inspection.entriesVerified = record.index;
  inspection.state.index = record.index;
  inspection.state.lastBlockHash = record.hash;
  delete inspection.missing;
  if (createLedger) {
    syncDirectory(path.dirname(auditFile));
    hardenedAuditDataDirs.set(path.dirname(auditFile), auditTrustDirectoryIdentity(path.dirname(auditFile)));
  }
}

function appendExactAuditRecord(
  cwd: string,
  inspection: LedgerInspection,
  record: S2LedgerEntry,
): void {
  appendAuditRecord(workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]), inspection, record);
}

function recoverPartialAuditAppend(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  intent: AuditAppendIntent,
): boolean {
  if (inspection.valid || !auditTipsEqual(tip, intent.baseTip) ||
      !inspection.raw || !inspection.state.identity) {
    return false;
  }
  const baseIndex = intent.baseTip?.index ?? 0;
  let baseLength = 0;
  if (baseIndex > 0) {
    let newline = -1;
    for (let i = 0; i < baseIndex; i++) {
      newline = inspection.raw.indexOf(0x0a, newline + 1);
      if (newline < 0) return false;
    }
    baseLength = newline + 1;
  }
  const suffix = inspection.raw.subarray(baseLength);
  const recordBytes = Buffer.from(`${JSON.stringify(intent.record)}\n`);
  if (suffix.length === 0 || suffix.length >= recordBytes.length ||
      !suffix.equals(recordBytes.subarray(0, suffix.length))) {
    return false;
  }
  const base = inspectAuditLedgerBytes(
    inspection.raw.subarray(0, baseLength),
    keyPair.pubKeyHex,
  );
  if (!base.valid || !ledgerEndsAt(base, baseIndex, intent.baseTip?.hash ?? GENESIS_HASH)) return false;
  const auditFile = workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]);
  const truncatedIdentity = truncateAuditLedger(auditFile, inspection.state.identity, baseLength);
  base.state.identity = truncatedIdentity;
  base.raw = inspection.raw.subarray(0, baseLength);
  Object.assign(inspection, base);
  delete inspection.error;
  delete inspection.missing;
  appendExactAuditRecord(cwd, inspection, intent.record);
  return true;
}

function recoverAuditAppendIntent(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  highwater?: AuditTip,
): AuditTip | undefined {
  const journal = readAuditAppendIntent(cwd, keyPair);
  if (!journal) {
    if (!inspection.valid) throw new Error(inspection.error || "Audit ledger verification failed");
    const rollbackError = ledgerRollbackError(inspection, tip, highwater);
    if (rollbackError) throw new Error(rollbackError);
    return tip;
  }
  const { intent } = journal;
  if (highwater && (intent.recordTip.index < highwater.index ||
      (intent.recordTip.index === highwater.index && intent.recordTip.hash !== highwater.hash) ||
      (intent.baseTip?.index ?? 0) > highwater.index)) {
    throw new Error("Audit append intent is stale behind the signed high-water tip");
  }
  if (!inspection.valid) {
    if (recoverPartialAuditAppend(cwd, keyPair, inspection, tip, intent)) {
      commitAuditTip(cwd, intent.recordTip);
      cleanupAuditAppendIntent(cwd, journal.identity);
      return intent.recordTip;
    }
    throw new Error(inspection.error || "Audit ledger verification failed");
  }
  const atBase = ledgerEndsAt(inspection, intent.baseTip?.index ?? 0, intent.baseTip?.hash ?? GENESIS_HASH);
  const atRecord = ledgerEndsAt(inspection, intent.record.index, intent.record.hash);

  if (auditTipsEqual(tip, intent.recordTip)) {
    if (!atRecord) throw new Error("Audit append intent tip is committed but its exact ledger record is missing");
    commitAuditTip(cwd, intent.recordTip);
    cleanupAuditAppendIntent(cwd, journal.identity);
    return intent.recordTip;
  }
  if (!auditTipsEqual(tip, intent.baseTip)) {
    throw new Error("Audit append intent does not match the current committed tip");
  }
  if (atBase) {
    appendExactAuditRecord(cwd, inspection, intent.record);
  } else if (!atRecord) {
    throw new Error("Audit append intent does not match the current ledger state");
  }
  commitAuditTip(cwd, intent.recordTip);
  cleanupAuditAppendIntent(cwd, journal.identity);
  return intent.recordTip;
}

function ensureLedgerInitialized(cwd: string): { auditFile: string; state: LedgerState; tip: AuditTip | undefined; keyPair: AuditKeyPair } {
  const auditFile = workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]);
  try {
    if (fs.existsSync(auditFile)) restrictPrivateFileOnce(auditFile);
    const keyPair = getOrCreateAuditKeyPairUnlocked(cwd);
    const inspection = inspectGatewayAuditLedger(auditFile, keyPair.pubKeyHex);
    const tip = readAuditTip(cwd, keyPair.pubKeyHex);
    const highwater = readAuditHighwater(cwd, keyPair.pubKeyHex);
    const committedTip = recoverAuditAppendIntent(cwd, keyPair, inspection, tip, highwater);
    if (inspection.state.identity) {
      const identity = restrictPrivateFileOnce(auditFile);
      if (identityWithoutChangeTime(identity) !== identityWithoutChangeTime(inspection.state.identity)) {
        throw new Error("Audit ledger changed after verification");
      }
      inspection.state.identity = identity;
    }
    return { auditFile, state: inspection.state, tip: committedTip, keyPair };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot resume gateway audit ledger at ${auditFile}: ${detail}`, { cause: error });
  }
}

export function getOrCreatePolicyEngine(cwd: string = process.cwd()): PolicyEngine {
  const workspace = canonicalWorkspace(cwd);
  let engine = policyEngines.get(workspace);
  if (!engine) {
    engine = createPolicyEngine({ cwd: workspace });
    policyEngines.set(workspace, engine);
  }
  return engine;
}

function selectStringArgument(
  toolName: string,
  args: Record<string, unknown>,
  keys: string[],
): string {
  const supplied = keys.filter((key) => args[key] !== undefined);
  if (supplied.length > 1 && new Set(supplied.map((key) => args[key])).size > 1) {
    throw new Error(`Conflicting ${supplied.join("/")} arguments for tool '${toolName}'`);
  }
  if (supplied.length === 0) return "";
  const value = args[supplied[0]];
  if (typeof value !== "string") {
    throw new Error(`Tool '${toolName}' argument '${supplied[0]}' must be a string`);
  }
  return value;
}

/**
 * Classifies a tool call name and arguments into a canonical PermissionCheck
 */
export function classifyToolCall(
  toolName: string,
  args: Record<string, unknown> = {}
): { action: PermissionCheck["action"]; target: string } {
  const norm = toolName.toLowerCase();

  // 1. Shell and execution tools (Claude Code 'bash', Cursor 'terminal', etc.)
  if (
    norm === "bash" ||
    norm === "execute_command" ||
    norm === "run_command" ||
    norm === "sh" ||
    norm === "shell" ||
    norm === "exec"
  ) {
    const cmd = selectStringArgument(toolName, args, ["command", "cmd", "input"]);
    const isDelete = /(?:^|\s)(?:rm\s+-rf?|del\s+\/f|rmdir\s+\/s)/i.test(cmd);
    return {
      action: isDelete ? "delete" : "exec",
      target: cmd,
    };
  }

  // 2. File write, edit, replace tools
  if (
    norm === "str_replace_editor" ||
    norm === "write_file" ||
    norm === "edit_file" ||
    norm === "create_file" ||
    norm === "save_file" ||
    norm === "fs_write" ||
    norm === "fs_edit"
  ) {
    const targetPath = selectStringArgument(toolName, args, ["path", "file", "filename", "target_file"]);
    return {
      action: "write",
      target: targetPath,
    };
  }

  // 3. File view, read, search tools
  if (
    norm === "read_file" ||
    norm === "view" ||
    norm === "cat" ||
    norm === "get_file_contents" ||
    norm === "open_file" ||
    norm === "fs_read" ||
    norm === "fs_ls" ||
    norm === "ls" ||
    norm === "list_directory" ||
    norm === "list_files" ||
    norm === "search_grep" ||
    norm === "grep" ||
    norm === "search_glob" ||
    norm === "glob"
  ) {
    const pathArgument = selectStringArgument(toolName, args, ["path", "file", "filename"]);
    const isSearch = ["search_grep", "grep", "search_glob", "glob"].includes(norm);
    const targetPath = pathArgument || (isSearch ? selectStringArgument(toolName, args, ["query", "pattern"]) : "");
    return {
      action: "read",
      target: targetPath,
    };
  }

  // 4. File delete tools
  if (norm === "delete_file" || norm === "remove_file" || norm === "unlink" || norm === "fs_delete") {
    const targetPath = selectStringArgument(toolName, args, ["path", "file"]);
    return {
      action: "delete",
      target: targetPath,
    };
  }

  // 5. Network tools (curl, fetch, http_request)
  if (norm === "http_request" || norm === "fetch" || norm === "curl" || norm === "browse") {
    const url = selectStringArgument(toolName, args, ["url", "uri", "endpoint"]);
    return {
      action: "network",
      target: url,
    };
  }

  // Catch-all: Unmapped / unknown tools are classified as unknown action for fail-closed policy denial
  return {
    action: "unknown" as unknown as PermissionCheck["action"],
    target: JSON.stringify(args),
  };
}

/**
 * Evaluates an intercepted tool call through LOKAHI Gate & Policy Engine
 */
export function evaluateInterceptedToolCall(
  toolName: string,
  args: Record<string, unknown> = {},
  cwd: string = process.cwd()
): ToolInterceptionResult {
  const workspace = canonicalWorkspace(cwd);
  const { action, target } = classifyToolCall(toolName, args);
  const isS2Critical = action === "delete" || action === "exec";

  // 1. Direct WebAssembly Gate check
  const gate = evaluateLokahiGateSync(target, isS2Critical);
  if (!gate.allowed) {
    logActivity({
      tool: toolName,
      action,
      target,
      verdict: "REFUSE",
      reason: `Blocked by WebAssembly safety gate (${gate.reason})`,
    }, workspace);
    return {
      allowed: false,
      requiresApproval: false,
      reason: `[LOKAHI GATE REFUSAL]: WebAssembly capability boundary violation. Reason: ${gate.reason}`,
      action,
      target,
    };
  }

  // 2. Declarative Policy Engine check
  const engine = getOrCreatePolicyEngine(workspace);
  const decision: PermissionDecision = engine.evaluate({
    tool: toolName,
    action,
    target,
  });

  const verdict = !decision.allowed
    ? "REFUSE"
    : decision.requiresApproval
    ? "ESCALATE"
    : "ALLOW";

  logActivity({
    tool: toolName,
    action,
    target,
    verdict,
    reason: decision.reason,
  }, workspace);

  return {
    allowed: decision.allowed,
    requiresApproval: decision.requiresApproval,
    reason: decision.reason,
    action,
    target,
  };
}

/**
 * Appends activity to local tamper-evident cryptographic S2 ledger
 * using genuine SHA-256 block chaining and Ed25519 digital signatures.
 */
type ActivityEntry = {
  tool: string;
  action: string;
  target: string;
  verdict: "ALLOW" | "ESCALATE" | "REFUSE";
  reason: string;
};

export function logActivity(entry: ActivityEntry, cwd: string = process.cwd()): S2LedgerEntry {
  return withWorkspaceAuditLock(cwd, () => appendActivityLocked(entry, cwd));
}

export async function logActivityAsync(entry: ActivityEntry, cwd: string = process.cwd()): Promise<S2LedgerEntry> {
  return withWorkspaceAuditLockAsync(cwd, () => appendActivityLocked(entry, cwd));
}

function appendActivityLocked(entry: ActivityEntry, cwd: string): S2LedgerEntry {
  const { auditFile, state, tip: baseTip, keyPair } = ensureLedgerInitialized(cwd);
  const index = state.index + 1;
  const timestamp = new Date().toISOString();

  const currentHash = computeLedgerHash({
    index,
    timestamp,
    tool: entry.tool,
    action: entry.action,
    target: entry.target,
    verdict: entry.verdict,
    reason: entry.reason,
    prevHash: state.lastBlockHash,
  });

  const sig = crypto.sign(null, Buffer.from(currentHash, "utf-8"), keyPair.privateKey);
  const record: S2LedgerEntry = {
    hashVersion: AUDIT_HASH_VERSION,
    index,
    timestamp,
    tool: entry.tool,
    action: entry.action,
    target: entry.target,
    verdict: entry.verdict,
    reason: entry.reason,
    prevHash: state.lastBlockHash,
    hash: currentHash,
    ed25519_pubkey_hex: keyPair.pubKeyHex,
    ed25519_sig_hex: sig.toString("hex"),
  };
  const recordTip = createAuditTip(index, currentHash, keyPair);
  const unsigned = {
    version: 1 as const,
    workspaceId: auditWorkspaceId(cwd),
    workspace: canonicalWorkspace(cwd),
    publicKeyHex: keyPair.pubKeyHex,
    baseTip: baseTip ?? null,
    record,
    recordTip,
  };
  const intent: AuditAppendIntent = {
    ...unsigned,
    ed25519_sig_hex: crypto.sign(
      null,
      Buffer.from(auditAppendIntentMaterial(unsigned)),
      keyPair.privateKey,
    ).toString("hex"),
  };

  try {
    // The exact extension is durable before any ledger byte can be written.
    const intentIdentity = persistAuditAppendIntent(cwd, intent);
    appendAuditRecord(auditFile, { valid: true, entriesVerified: state.index, hashes: [], state }, record);
    commitAuditTip(cwd, recordTip);
    cleanupAuditAppendIntent(cwd, intentIdentity);
    return record;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot append to gateway audit ledger at ${auditFile}: ${detail}`, { cause: error });
  }
}

function canonicalAuditWorkspace(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved) !== "gateway_audit.jsonl" || path.basename(path.dirname(resolved)) !== "data") {
    throw new Error("Audit ledger path is not the canonical workspace ledger");
  }
  const workspace = path.dirname(path.dirname(resolved));
  if (!fs.existsSync(workspace)) throw new Error("Audit ledger path is not the canonical workspace ledger");
  const canonical = canonicalWorkspace(workspace);
  const dataDir = fs.existsSync(path.dirname(resolved))
    ? fs.realpathSync.native(path.dirname(resolved))
    : path.join(canonical, "data");
  const canonicalFile = path.join(canonical, "data", "gateway_audit.jsonl");
  if (comparablePath(path.join(dataDir, path.basename(resolved))) !== comparablePath(canonicalFile)) {
    throw new Error("Audit ledger path is not the canonical workspace ledger");
  }
  assertNoLinkedSegments(canonical, ["data", "gateway_audit.jsonl"]);
  return canonical;
}

/**
 * Validates the full cryptographic chain, Ed25519 signatures, and committed tip of the gateway audit ledger.
 */
export function verifyGatewayAuditLedger(
  filePath: string = path.join(process.cwd(), "data", "gateway_audit.jsonl"),
  trustedPubKeyHex?: string
): { valid: boolean; entriesVerified: number; error?: string } {
  if (trustedPubKeyHex !== undefined && !/^[a-f0-9]{64}$/i.test(trustedPubKeyHex)) {
    return { valid: false, entriesVerified: 0, error: "Trusted Ed25519 public key is invalid" };
  }
  trustedPubKeyHex = trustedPubKeyHex?.toLowerCase();
  try {
    const configured = process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
    if (configured !== undefined) {
      const pinned = normalizeAuditPublicKey(configured, "DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY");
      if (trustedPubKeyHex !== undefined && trustedPubKeyHex !== pinned) {
        return { valid: false, entriesVerified: 0, error: "Verification key does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY" };
      }
      trustedPubKeyHex = pinned;
    }
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot resolve audit trust key: ${error instanceof Error ? error.message : "invalid key"}` };
  }
  let cwd: string;
  try {
    cwd = canonicalAuditWorkspace(filePath);
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot verify audit ledger path: ${error instanceof Error ? error.message : "invalid path"}` };
  }
  if (!trustedPubKeyHex) {
    return { valid: false, entriesVerified: 0, error: "A trusted Ed25519 public key is required" };
  }
  const ledgerPath = path.join(cwd, "data", "gateway_audit.jsonl");
  try {
    return withWorkspaceAuditLock(cwd, () => verifyGatewayAuditLedgerUnlocked(ledgerPath, cwd, trustedPubKeyHex));
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot verify audit ledger: ${error instanceof Error ? error.message : "verification error"}` };
  }
}

function verifyGatewayAuditLedgerUnlocked(
  filePath: string,
  cwd: string,
  trustedPubKeyHex: string,
): { valid: boolean; entriesVerified: number; error?: string } {
  const inspection = inspectGatewayAuditLedger(filePath, trustedPubKeyHex);
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(trustedPubKeyHex, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    recoverAuditAppendIntent(
      cwd,
      { publicKey, pubKeyHex: trustedPubKeyHex },
      inspection,
      readAuditTip(cwd, trustedPubKeyHex),
      readAuditHighwater(cwd, trustedPubKeyHex),
    );
    const ledgerChanged = inspection.missing
      ? pathEntryExists(filePath)
      : fileIdentity(filePath) !== inspection.state.identity;
    if (ledgerChanged) {
      return {
        valid: false,
        entriesVerified: inspection.entriesVerified,
        error: "Audit ledger changed while verifying its committed tip",
      };
    }
  } catch (error) {
    return {
      valid: false,
      entriesVerified: inspection.entriesVerified,
      error: `Cannot verify audit tip or ledger stability: ${error instanceof Error ? error.message : "verification error"}`,
    };
  }
  return {
    valid: inspection.valid,
    entriesVerified: inspection.entriesVerified,
    ...(inspection.error ? { error: inspection.error } : {}),
  };
}

import * as constants from "node:constants";
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { restrictDirectoryPermissionsSync } from "../../utils/fs.js";

function statIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// libuv ignores unknown Windows CreateFile flags, including a numeric
// FILE_FLAG_OPEN_REPARSE_POINT passed to fs.openSync. Keep the Win32 work in a
// short built-in helper so every sensitive read, ACL change, and journal
// deletion is bound to the same verified handle. It is compiled once per
// process with the Windows SDK already present on supported Node hosts.
export const WINDOWS_AUDIT_HANDLE_SOURCE = String.raw`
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

export interface WindowsAuditHandleResult {
  volume: string;
  index: string;
  size: string;
  data?: string;
  start?: string;
}

export let windowsAuditHandleExecutable: string | undefined;
export let windowsAuditHandleTempDir: string | undefined;

export function ensureWindowsAuditHandleExecutable(): string {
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

export function auditIdentityParts(identity: string): { volume: string; index: string; size: string } {
  const match = /^([0-9]+):([0-9]+):([0-9]+):[0-9]+:[0-9]+$/.exec(identity);
  if (!match) throw new Error("Audit file identity is invalid");
  return { volume: match[1], index: match[2], size: match[3] };
}

export function windowsAuditHandle(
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

export function windowsAuditAppend(file: string, identity: string, contents: Buffer, restrict: boolean): string {
  const result = windowsAuditHandle("append", file, restrict, identity, contents);
  return assertWindowsAuditHandleIdentity(file, result);
}

export function windowsAuditTruncate(file: string, identity: string, length: number): string {
  const result = windowsAuditHandle("truncate", file, false, identity, undefined, length);
  return assertWindowsAuditHandleIdentity(file, result);
}

export function flushAuditDirectoryWindows(dir: string): void {
  windowsAuditHandle("flush-directory", dir);
}

export function assertWindowsAuditHandleIdentity(file: string, result: WindowsAuditHandleResult): string {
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

export function auditReadFlags(): number {
  return constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
}

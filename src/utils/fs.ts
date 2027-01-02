import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  realpathSync,
  lstatSync,
  statSync,
  chmodSync,
  openSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  appendFile,
  chmod as chmodAsync,
  lstat,
  stat as statAsync,
  mkdir,
  open,
  readFile as readFileAsync,
  writeFile as writeFileAsync,
  rename,
  rm,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { execFile, execFileSync } from "node:child_process";

const WINDOWS_SYSTEM_SID = "S-1-5-18";
const WINDOWS_ACL_TIMEOUT_MS = 30_000;

interface WindowsUserIdentity {
  sid: string;
}

interface NativeDacl {
  descriptor: string;
  aces: string[];
  trustees: string[];
}

let userIdentityPromise: Promise<WindowsUserIdentity> | undefined;
let cachedUserIdentity: WindowsUserIdentity | undefined;

function windowsSystemTool(name: string): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", `${name}.exe`);
}

/**
 * Promise wrapper that always resolves to `{ stdout, stderr }`.
 *
 * `util.promisify(execFile)` relies on Node's `util.promisify.custom` symbol.
 * Callers (notably the offline test suites) may wrap `execFile` in a `vi.fn`,
 * which drops that symbol; promisify then resolves to the bare stdout string
 * and `{ stdout }` destructuring yields `undefined`. Building the promise
 * explicitly keeps both the async and sync identity lookups consistent.
 */
function execFileAsync(
  file: string,
  args: readonly string[],
  options: Parameters<typeof execFile>[2] = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

function parseUserIdentity(output: string): WindowsUserIdentity {
  // `whoami /user /fo csv /nh` normally emits `"domain\user","S-1-5-..."`.
  // Locale settings, BOMs, header rows and whitespace can change everything
  // around the SID, but the SID itself is locale-independent, so match it
  // directly rather than depending on a strict CSV field layout.
  const sid = /S-1-[0-9-]+/.exec(output.replace(/^\uFEFF/, ""))?.[0];
  if (!sid) throw new Error("Could not determine the current Windows user identity");
  return { sid };
}

const WHOAMI_ARG_SETS: readonly (readonly string[])[] = [
  ["/user", "/fo", "csv", "/nh"],
  ["/user"], // plain table output fallback for older/localized hosts
];

async function currentUserIdentity(): Promise<WindowsUserIdentity> {
  userIdentityPromise ??= (async () => {
    let lastError: unknown;
    for (const args of WHOAMI_ARG_SETS) {
      try {
        const { stdout } = await execFileAsync(windowsSystemTool("whoami"), args, {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10_000,
        });
        cachedUserIdentity = parseUserIdentity(stdout);
        return cachedUserIdentity;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("Could not determine the current Windows user identity");
  })().catch((error) => {
    userIdentityPromise = undefined;
    throw error;
  });
  return userIdentityPromise;
}

function currentUserIdentitySync(): WindowsUserIdentity {
  if (cachedUserIdentity) return cachedUserIdentity;
  let lastError: unknown;
  for (const args of WHOAMI_ARG_SETS) {
    try {
      cachedUserIdentity = parseUserIdentity(execFileSync(windowsSystemTool("whoami"), args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      }));
      return cachedUserIdentity;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Could not determine the current Windows user identity");
}

const WINDOWS_PRIVATE_ACL_SCRIPT = `
$ErrorActionPreference = 'Stop'
$paths = @($env:DIRGHA_ACL_PATHS | ConvertFrom-Json | ForEach-Object { $_ })
$sid = $env:DIRGHA_ACL_SID
$identity = New-Object System.Security.Principal.SecurityIdentifier($sid)
$system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$propagation = [System.Security.AccessControl.PropagationFlags]::None
function Set-PrivateAcl([string]$path) {
  $isDirectory = [System.IO.Directory]::Exists($path)
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  if ($isDirectory) {
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  }
  $userRule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', $inheritance, $propagation, 'Allow')
  $systemRule = New-Object System.Security.AccessControl.FileSystemAccessRule($system, 'FullControl', $inheritance, $propagation, 'Allow')
  if ($isDirectory) {
    $acl = [System.IO.Directory]::GetAccessControl($path)
  } else {
    $acl = [System.IO.File]::GetAccessControl($path)
  }
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  [void]$acl.AddAccessRule($userRule)
  [void]$acl.AddAccessRule($systemRule)
  if ($isDirectory) {
    [System.IO.Directory]::SetAccessControl($path, $acl)
  } else {
    [System.IO.File]::SetAccessControl($path, $acl)
  }
}
foreach ($path in $paths) { Set-PrivateAcl $path }
`;

const WINDOWS_PRIVATE_ACL_VERIFY_SCRIPT = `
$ErrorActionPreference = 'Stop'
$paths = @($env:DIRGHA_ACL_PATHS | ConvertFrom-Json | ForEach-Object { $_ })
$sid = $env:DIRGHA_ACL_SID
$result = @()
foreach ($path in $paths) {
  $isDirectory = [System.IO.Directory]::Exists($path)
  $sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  if ($isDirectory) {
    $acl = [System.IO.Directory]::GetAccessControl($path, $sections)
  } else {
    $acl = [System.IO.File]::GetAccessControl($path, $sections)
  }
  $rules = @($acl.Access)
  $identities = @($rules | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value })
  $expectedInheritance = [System.Security.AccessControl.InheritanceFlags]::None
  if ($isDirectory) {
    $expectedInheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  }
  $valid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $sid -and
    $acl.AreAccessRulesProtected -and $rules.Count -eq 2 -and
    @($identities | Where-Object { $_ -eq $sid }).Count -eq 1 -and
    @($identities | Where-Object { $_ -eq 'S-1-5-18' }).Count -eq 1
  foreach ($rule in $rules) {
    $valid = $valid -and $rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
      $rule.FileSystemRights -eq [System.Security.AccessControl.FileSystemRights]::FullControl -and
      $rule.InheritanceFlags -eq $expectedInheritance -and
      $rule.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None -and
      -not $rule.IsInherited
  }
  $result += [pscustomobject]@{ Path = $path; Valid = [bool]$valid }
}
ConvertTo-Json -InputObject $result -Depth 4 -Compress
`;

const WINDOWS_PRIVATE_ACL_SET_AND_VERIFY_SCRIPT = `
${WINDOWS_PRIVATE_ACL_SCRIPT}
${WINDOWS_PRIVATE_ACL_VERIFY_SCRIPT}
if (@($result | Where-Object { -not $_.Valid }).Count -gt 0) {
  throw 'Windows ACL verification failed after restricting private paths'
}
`;

const WINDOWS_PRIVATE_WRITE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DirghaPrivateFileMove {
  public const int ReplaceExisting = 0x1;
  public const int WriteThrough = 0x8;
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool MoveFileEx(string source, string target, int flags);
}
'@
$target = $env:DIRGHA_PRIVATE_TARGET
$temp = $env:DIRGHA_PRIVATE_TEMP
$sid = $env:DIRGHA_ACL_SID
$identity = New-Object System.Security.Principal.SecurityIdentifier($sid)
$system = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
function Assert-PrivateFileAcl([string]$path) {
  $sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  $acl = [System.IO.File]::GetAccessControl($path, $sections)
  $rules = @($acl.Access)
  $identities = @($rules | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value })
  $valid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq $sid -and
    $acl.AreAccessRulesProtected -and $rules.Count -eq 2 -and
    @($identities | Where-Object { $_ -eq $sid }).Count -eq 1 -and
    @($identities | Where-Object { $_ -eq 'S-1-5-18' }).Count -eq 1
  foreach ($rule in $rules) {
    $valid = $valid -and $rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
      $rule.FileSystemRights -eq [System.Security.AccessControl.FileSystemRights]::FullControl -and
      $rule.InheritanceFlags -eq [System.Security.AccessControl.InheritanceFlags]::None -and
      $rule.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None -and
      -not $rule.IsInherited
  }
  if (-not $valid) { throw 'Windows private file ACL verification failed' }
}
function Set-PrivateFileAcl([string]$path) {
  $sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  $acl = [System.IO.File]::GetAccessControl($path, $sections)
  $acl.SetOwner($identity)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) {
    [void]$acl.RemoveAccessRuleSpecific($rule)
  }
  [void]$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'Allow')))
  [void]$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($system, 'FullControl', 'Allow')))
  [System.IO.File]::SetAccessControl($path, $acl)
}
$security = New-Object System.Security.AccessControl.FileSecurity
$security.SetOwner($identity)
$security.SetAccessRuleProtection($true, $false)
[void]$security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'Allow')))
[void]$security.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($system, 'FullControl', 'Allow')))
$stream = $null
try {
  $stream = New-Object System.IO.FileStream($temp, [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::Write, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $security)
  Assert-PrivateFileAcl $temp
  $stdin = [Console]::OpenStandardInput()
  $stdin.CopyTo($stream)
  $stream.Flush($true)
  $stream.Close()
  $stream = $null
  Assert-PrivateFileAcl $temp
  $flags = [DirghaPrivateFileMove]::ReplaceExisting -bor [DirghaPrivateFileMove]::WriteThrough
  if (-not [DirghaPrivateFileMove]::MoveFileEx($temp, $target, $flags)) {
    throw "Windows private file publication failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  try {
    Assert-PrivateFileAcl $target
  } catch {
    $verificationError = $_
    $cleanupStream = $null
    $cleanupFailed = $false
    try { Set-PrivateFileAcl $target } catch { $cleanupFailed = $true }
    if (-not $cleanupFailed) {
      try {
        $cleanupStream = [System.IO.File]::Open($target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
        $cleanupStream.SetLength(0)
        $cleanupStream.Flush($true)
        $cleanupStream.Close()
        $cleanupStream = $null
      } catch {
        $cleanupFailed = $true
      } finally {
        if ($null -ne $cleanupStream) { $cleanupStream.Close() }
      }
    }
    try { [System.IO.File]::Delete($target) } catch { $cleanupFailed = $true }
    if ([System.IO.File]::Exists($target)) {
      try {
        Assert-PrivateFileAcl $target
        if ((New-Object System.IO.FileInfo($target)).Length -ne 0) {
          throw 'published private file was not truncated'
        }
      } catch {
        throw "Windows private file cleanup failed: $($_.Exception.Message)"
      }
    }
    throw $verificationError
  }
} finally {
  if ($null -ne $stream) { $stream.Close() }
  if ([System.IO.File]::Exists($temp)) { [System.IO.File]::Delete($temp) }
}
`;

const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  WD: "S-1-1-0",
  CO: "S-1-3-0",
  CG: "S-1-3-1",
  OW: "S-1-3-4",
  SY: WINDOWS_SYSTEM_SID,
  LS: "S-1-5-19",
  NS: "S-1-5-20",
  IU: "S-1-5-4",
  SU: "S-1-5-6",
  AN: "S-1-5-7",
  PS: "S-1-5-10",
  AC: "S-1-5-11",
  BA: "S-1-5-32-544",
  BU: "S-1-5-32-545",
  BG: "S-1-5-32-546",
  PU: "S-1-5-32-547",
  AO: "S-1-5-32-548",
  SO: "S-1-5-32-549",
  PO: "S-1-5-32-550",
  BO: "S-1-5-32-551",
  RE: "S-1-5-32-552",
  RA: "S-1-5-32-553",
  RU: "S-1-5-32-554",
  RD: "S-1-5-32-555",
  NO: "S-1-5-32-556",
};

function windowsPowerShell(): string {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * The module path a Windows PowerShell 5.1 child expects, computed rather than
 * inherited.
 *
 * A parent PowerShell 7 session (or a CI runner that installs 7) sets
 * PSModulePath to 7.x directories, including the 7 `$PSHOME\Modules` that ships
 * its own `Microsoft.PowerShell.Security`. A 5.1 child that inherits that list
 * resolves `Get-Acl` / `Set-Acl` against the 7 module, fails the version
 * manifest, and dies with "the module could not be loaded" - so the ACL script
 * never runs. The Rust adapters (`crates/dirgha-core`, `crates/lokahi-gate`)
 * already pin this; the TypeScript path did not.
 */
export function windowsPowerShellModulePath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const userProfile = env.USERPROFILE ?? env.UserProfile ?? "";
  return [
    userProfile ? join(userProfile, "Documents", "WindowsPowerShell", "Modules") : "",
    join(programFiles, "WindowsPowerShell", "Modules"),
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
  ]
    .filter((part) => part.length > 0)
    .join(";");
}

let aclProbe: boolean | undefined;

/**
 * Whether this host actually lets the process rewrite a DACL.
 *
 * Pinning `PSModulePath` (above) makes `Microsoft.PowerShell.Security` load, so
 * the ACL script runs instead of dying with "the module could not be loaded" -
 * that was T-226 and it is fixed. A second, separate limit remains: on a volume
 * where the caller does not hold `WRITE_DAC` (an unelevated shell on a
 * secondary drive, for instance) `SetAccessControl` is refused with
 * `UnauthorizedAccessException`. That is the host's permission, not a defect in
 * the restriction code, and a test that asserts it would be reporting the
 * machine rather than the implementation.
 *
 * Probed once, against a throwaway file in the OS temp directory, and cached:
 * the answer cannot change during a single test run.
 */
export function canRestrictWindowsAcl(): boolean {
  if (process.platform !== "win32") return false;
  if (aclProbe !== undefined) return aclProbe;
  let probeDir: string | undefined;
  try {
    probeDir = mkdtempSync(join(tmpdir(), "dirgha-acl-probe-"));
    const target = join(probeDir, "probe");
    writeFileSync(target, "probe", { mode: 0o600 });
    restrictFilePermissionsSync(target);
    aclProbe = true;
  } catch {
    aclProbe = false;
  } finally {
    if (probeDir) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        /* the probe directory is best-effort cleanup */
      }
    }
  }
  return aclProbe;
}

function windowsAclEnv(paths: readonly string[], sid: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DIRGHA_ACL_PATHS: JSON.stringify(paths),
    DIRGHA_ACL_SID: sid,
    // Replace any inherited PowerShell 7 module path. See
    // windowsPowerShellModulePath for why this cannot be `...process.env` alone.
    PSModulePath: windowsPowerShellModulePath(),
  };
}

function aclSnapshotPath(): string {
  return join(tmpdir(), `dirgha-acl-${process.pid}-${randomBytes(8).toString("hex")}.acl`);
}

function parseNativeDacl(sddl: string): NativeDacl | undefined {
  const firstAce = sddl.indexOf("(");
  if (firstAce < 0) return undefined;
  const descriptor = sddl.slice(0, firstAce);
  const body = sddl.slice(firstAce);
  const matches = [...body.matchAll(/\([^()]*\)/g)];
  if (matches.map((match) => match[0]).join("") !== body) return undefined;
  const aces: string[] = [];
  const trustees: string[] = [];
  for (const match of matches) {
    const fields = match[0].slice(1, -1).split(";");
    if (fields.length < 6) return undefined;
    const trustee = fields[fields.length - 1];
    const sid = /^S-1-[0-9-]+$/.test(trustee) ? trustee : SDDL_SID_ALIASES[trustee];
    if (!sid) return undefined;
    fields[fields.length - 1] = sid;
    aces.push(`(${fields.join(";")})`);
    trustees.push(sid);
  }
  return { descriptor, aces, trustees: [...new Set(trustees)] };
}

function readNativeDaclSync(filePath: string, snapshotPath: string): string {
  writeFileSync(snapshotPath, "");
  execFileSync(windowsSystemTool("icacls"), [filePath, "/save", snapshotPath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: WINDOWS_ACL_TIMEOUT_MS,
  });
  const lines = readFileSync(snapshotPath).toString("utf16le").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length !== 2 || !lines[1].startsWith("D:")) {
    throw new Error(`Could not read the Windows ACL for ${filePath}`);
  }
  return lines[1];
}

async function readNativeDacl(filePath: string, snapshotPath: string): Promise<string> {
  await writeFileAsync(snapshotPath, "");
  await execFileAsync(windowsSystemTool("icacls"), [filePath, "/save", snapshotPath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: WINDOWS_ACL_TIMEOUT_MS,
  });
  const lines = (await readFileAsync(snapshotPath)).toString("utf16le").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  if (lines.length !== 2 || !lines[1].startsWith("D:")) {
    throw new Error(`Could not read the Windows ACL for ${filePath}`);
  }
  return lines[1];
}

function expectedNativeAces(directory: boolean, sid: string): string[] {
  const inheritance = directory ? "OICI" : "";
  return [
    `(A;${inheritance};FA;;;${sid})`,
    `(A;${inheritance};FA;;;${WINDOWS_SYSTEM_SID})`,
  ].sort();
}

function nativeDaclMatches(acl: NativeDacl | undefined, directory: boolean, sid: string): boolean {
  // icacls can retain SE_DACL_AUTO_INHERITED (AI) after removing inherited
  // ACEs. P still protects the DACL; exact ACE comparison rejects ID/IO/NP.
  return (acl?.descriptor === "D:P" || acl?.descriptor === "D:PAI") &&
    JSON.stringify([...acl.aces].sort()) === JSON.stringify(expectedNativeAces(directory, sid));
}

function parseAclVerification(output: string, expectedPaths: number): boolean[] {
  const parsed: unknown = JSON.parse(output);
  if (!Array.isArray(parsed) || parsed.length !== expectedPaths ||
      parsed.some((entry) => !entry || typeof entry !== "object" || typeof (entry as { Valid?: unknown }).Valid !== "boolean")) {
    throw new Error("Windows ACL verification returned an invalid result");
  }
  return parsed.map((entry) => (entry as { Valid: boolean }).Valid);
}

function verifyWithPowerShellSync(paths: readonly string[], sid: string): boolean[] {
  const output = execFileSync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_ACL_VERIFY_SCRIPT],
    { env: windowsAclEnv(paths, sid), encoding: "utf8", windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  return parseAclVerification(output, paths.length);
}

async function verifyWithPowerShell(paths: readonly string[], sid: string): Promise<boolean[]> {
  const { stdout } = await execFileAsync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_ACL_VERIFY_SCRIPT],
    { env: windowsAclEnv(paths, sid), windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  return parseAclVerification(stdout, paths.length);
}

function restrictWithPowerShellSync(
  paths: readonly string[],
  directories: readonly string[],
  sid: string,
): void {
  const allPaths = [...paths, ...directories];
  const output = execFileSync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_ACL_SET_AND_VERIFY_SCRIPT],
    { env: windowsAclEnv(allPaths, sid), encoding: "utf8", windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  if (parseAclVerification(output, allPaths.length).some((valid) => !valid)) {
    throw new Error("Windows ACL verification failed after restricting private paths");
  }
}

async function restrictWithPowerShell(
  paths: readonly string[],
  directories: readonly string[],
  sid: string,
): Promise<void> {
  const allPaths = [...paths, ...directories];
  const { stdout } = await execFileAsync(
    windowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_ACL_SET_AND_VERIFY_SCRIPT],
    { env: windowsAclEnv(allPaths, sid), windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  if (parseAclVerification(stdout, allPaths.length).some((valid) => !valid)) {
    throw new Error("Windows ACL verification failed after restricting private paths");
  }
}

function privateWriteTempPath(filePath: string): string {
  return join(dirname(filePath), `.${basename(filePath)}.${randomBytes(12).toString("hex")}.tmp`);
}

function writePrivateFileWithPowerShellSync(filePath: string, contents: string, sid: string): void {
  const tempPath = privateWriteTempPath(filePath);
  try {
    execFileSync(
      windowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_WRITE_SCRIPT],
      {
        env: {
          ...process.env,
          DIRGHA_PRIVATE_TARGET: filePath,
          DIRGHA_PRIVATE_TEMP: tempPath,
          DIRGHA_ACL_SID: sid,
        },
        input: contents,
        encoding: "utf8",
        windowsHide: true,
        timeout: WINDOWS_ACL_TIMEOUT_MS,
      },
    );
  } finally {
    try { rmSync(tempPath, { force: true }); } catch {}
  }
}

function writePrivateFileWithPowerShell(filePath: string, contents: string, sid: string): Promise<void> {
  const tempPath = privateWriteTempPath(filePath);
  return new Promise<void>((resolve, reject) => {
    let stdinError: Error | undefined;
    const child = execFile(
      windowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PRIVATE_WRITE_SCRIPT],
      {
        env: {
          ...process.env,
          DIRGHA_PRIVATE_TARGET: filePath,
          DIRGHA_PRIVATE_TEMP: tempPath,
          DIRGHA_ACL_SID: sid,
        },
        windowsHide: true,
        timeout: WINDOWS_ACL_TIMEOUT_MS,
      },
      (error) => {
        if (error) reject(error);
        else if (stdinError) reject(stdinError);
        else resolve();
      },
    );
    child.stdin?.on("error", (error) => {
      stdinError = error;
      child.kill();
    });
    child.stdin?.end(contents, "utf8");
  }).finally(() => {
    try { rmSync(tempPath, { force: true }); } catch {}
  });
}

function nativeObjectStateSync(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  snapshotPath: string,
): { acl: NativeDacl | undefined; matches: boolean } {
  const acl = parseNativeDacl(readNativeDaclSync(filePath, snapshotPath));
  if (!nativeDaclMatches(acl, directory, identity.sid)) return { acl, matches: false };
  return { acl, matches: verifyWithPowerShellSync([filePath], identity.sid)[0] };
}

async function nativeObjectState(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  snapshotPath: string,
): Promise<{ acl: NativeDacl | undefined; matches: boolean }> {
  const acl = parseNativeDacl(await readNativeDacl(filePath, snapshotPath));
  if (!nativeDaclMatches(acl, directory, identity.sid)) return { acl, matches: false };
  return { acl, matches: (await verifyWithPowerShell([filePath], identity.sid))[0] };
}

function setNativePrivateAclSync(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  acl: NativeDacl,
): void {
  const inheritance = directory ? "(OI)(CI)F" : "F";
  const remove = acl.trustees.length > 0
    ? ["/remove", ...acl.trustees.map((sid) => `*${sid}`)]
    : [];
  execFileSync(
    windowsSystemTool("icacls"),
    [
      filePath,
      "/inheritance:r",
      ...remove,
      "/grant:r",
      `*${identity.sid}:${inheritance}`,
      `*${WINDOWS_SYSTEM_SID}:${inheritance}`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  execFileSync(windowsSystemTool("icacls"), [filePath, "/setowner", `*${identity.sid}`], {
    encoding: "utf8",
    windowsHide: true,
    timeout: WINDOWS_ACL_TIMEOUT_MS,
  });
}

async function setNativePrivateAcl(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  acl: NativeDacl,
): Promise<void> {
  const inheritance = directory ? "(OI)(CI)F" : "F";
  const remove = acl.trustees.length > 0
    ? ["/remove", ...acl.trustees.map((sid) => `*${sid}`)]
    : [];
  await execFileAsync(
    windowsSystemTool("icacls"),
    [
      filePath,
      "/inheritance:r",
      ...remove,
      "/grant:r",
      `*${identity.sid}:${inheritance}`,
      `*${WINDOWS_SYSTEM_SID}:${inheritance}`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS },
  );
  await execFileAsync(windowsSystemTool("icacls"), [filePath, "/setowner", `*${identity.sid}`], {
    encoding: "utf8",
    windowsHide: true,
    timeout: WINDOWS_ACL_TIMEOUT_MS,
  });
}

function hardenNativeObjectSync(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  snapshotPath: string,
): void {
  const state = nativeObjectStateSync(filePath, directory, identity, snapshotPath);
  if (state.matches) return;
  if (!state.acl || !nativeDaclMatches(state.acl, directory, identity.sid)) {
    restrictWithPowerShellSync(directory ? [] : [filePath], directory ? [filePath] : [], identity.sid);
    return;
  }
  setNativePrivateAclSync(filePath, directory, identity, state.acl);
  if (!nativeObjectStateSync(filePath, directory, identity, snapshotPath).matches) {
    throw new Error(`Windows ACL verification failed after restricting ${filePath}`);
  }
}

async function hardenNativeObject(
  filePath: string,
  directory: boolean,
  identity: WindowsUserIdentity,
  snapshotPath: string,
): Promise<void> {
  const state = await nativeObjectState(filePath, directory, identity, snapshotPath);
  if (state.matches) return;
  if (!state.acl || !nativeDaclMatches(state.acl, directory, identity.sid)) {
    await restrictWithPowerShell(directory ? [] : [filePath], directory ? [filePath] : [], identity.sid);
    return;
  }
  await setNativePrivateAcl(filePath, directory, identity, state.acl);
  if (!(await nativeObjectState(filePath, directory, identity, snapshotPath)).matches) {
    throw new Error(`Windows ACL verification failed after restricting ${filePath}`);
  }
}

export async function restrictPrivatePaths(
  paths: readonly string[],
  directories: readonly string[] = [],
): Promise<void> {
  if (paths.length === 0 && directories.length === 0) return;
  if (process.platform !== "win32") {
    await Promise.all(directories.map((path) => chmodAsync(path, 0o700)));
    await Promise.all(paths.map((path) => chmodAsync(path, 0o600)));
    return;
  }
  const identity = await currentUserIdentity();
  if (paths.length + directories.length > 1) {
    await restrictWithPowerShell(paths, directories, identity.sid);
    return;
  }
  const snapshotPath = aclSnapshotPath();
  await writeFileAsync(snapshotPath, "", { flag: "wx", mode: 0o600 });
  try {
    for (const filePath of paths) {
      await hardenNativeObject(filePath, (await statAsync(filePath)).isDirectory(), identity, snapshotPath);
    }
    for (const directory of directories) {
      await hardenNativeObject(directory, (await statAsync(directory)).isDirectory(), identity, snapshotPath);
    }
  } finally {
    await rm(snapshotPath, { force: true }).catch(() => {});
  }
}

export function restrictPrivatePathsSync(
  paths: readonly string[],
  directories: readonly string[] = [],
): void {
  if (paths.length === 0 && directories.length === 0) return;
  if (process.platform !== "win32") {
    for (const path of directories) chmodSync(path, 0o700);
    for (const path of paths) chmodSync(path, 0o600);
    return;
  }
  const identity = currentUserIdentitySync();
  if (paths.length + directories.length > 1) {
    restrictWithPowerShellSync(paths, directories, identity.sid);
    return;
  }
  const snapshotPath = aclSnapshotPath();
  writeFileSync(snapshotPath, "", { flag: "wx", mode: 0o600 });
  try {
    for (const filePath of paths) {
      hardenNativeObjectSync(filePath, statSync(filePath).isDirectory(), identity, snapshotPath);
    }
    for (const directory of directories) {
      hardenNativeObjectSync(directory, statSync(directory).isDirectory(), identity, snapshotPath);
    }
  } finally {
    try { rmSync(snapshotPath, { force: true }); } catch {}
  }
}

export async function restrictFilePermissions(filePath: string): Promise<void> {
  await restrictPrivatePaths([filePath]);
}

export function restrictFilePermissionsSync(filePath: string): void {
  restrictPrivatePathsSync([filePath]);
}

export async function restrictDirectoryPermissions(filePath: string): Promise<void> {
  await restrictPrivatePaths([], [filePath]);
}

export function restrictDirectoryPermissionsSync(filePath: string): void {
  restrictPrivatePathsSync([], [filePath]);
}

async function hardenExistingPrivateTarget(filePath: string): Promise<void> {
  try {
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Private file target must be a regular file");
    await restrictFilePermissions(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function hardenExistingPrivateTargetSync(filePath: string): void {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Private file target must be a regular file");
    restrictFilePermissionsSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function writePrivateFile(filePath: string, contents: string): Promise<void> {
  await hardenExistingPrivateTarget(filePath);
  if (process.platform === "win32") {
    const identity = await currentUserIdentity();
    await writePrivateFileWithPowerShell(filePath, contents, identity.sid);
    return;
  }
  const tmpDir = `${filePath}.tmp-dir-${randomBytes(8).toString("hex")}`;
  const tmp = join(tmpDir, "payload");
  let created = false;
  try {
    await mkdir(tmpDir, { mode: 0o700 });
    created = true;
    await restrictPrivatePaths([], [tmpDir]);
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await restrictFilePermissions(tmp);
    await rename(tmp, filePath);
  } finally {
    if (created) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Create a directory tree with 0700 on every segment this call creates.
 * An existing directory is left exactly as it is (never chmod-ed).
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  const info = await statAsync(dir).catch(() => undefined);
  if (info) return;
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

export function ensurePrivateDirSync(dir: string): void {
  let exists = true;
  try {
    statSync(dir);
  } catch {
    exists = false;
  }
  if (exists) return;
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/**
 * Append to a private store file: a new file is created 0600 regardless of
 * the umask, and an existing file is tightened to 0600 on POSIX.
 */
export async function appendPrivateFile(filePath: string, contents: string): Promise<void> {
  await appendFile(filePath, contents, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  if (process.platform !== "win32") {
    await chmodAsync(filePath, PRIVATE_FILE_MODE).catch(() => {});
  }
}

/** Write a private store file in place, creating it 0600 and tightening an existing one. */
export async function writePrivateTextFile(filePath: string, contents: string): Promise<void> {
  await writeFileAsync(filePath, contents, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  if (process.platform !== "win32") {
    await chmodAsync(filePath, PRIVATE_FILE_MODE).catch(() => {});
  }
}

export function writePrivateFileSync(filePath: string, contents: string): void {
  hardenExistingPrivateTargetSync(filePath);
  if (process.platform === "win32") {
    const identity = currentUserIdentitySync();
    writePrivateFileWithPowerShellSync(filePath, contents, identity.sid);
    return;
  }
  const tmpDir = `${filePath}.tmp-dir-${randomBytes(8).toString("hex")}`;
  const tmp = join(tmpDir, "payload");
  let created = false;
  try {
    mkdirSync(tmpDir, { mode: 0o700 });
    created = true;
    restrictPrivatePathsSync([], [tmpDir]);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    restrictFilePermissionsSync(tmp);
    renameSync(tmp, filePath);
  } finally {
    if (created) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

/**
 * Canonicalize a path even if leaf segments do not exist yet by walking up to
 * the nearest existing ancestor, resolving symlinks via realpathSync, and
 * re-appending the remaining relative segments.
 */
export function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.unshift(relative(parent, current));
      current = parent;
      try {
        const realAncestor = realpathSync(current);
        return join(realAncestor, ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

export function isValidCwdPath(
  cwd: string,
  relativePath: string,
  opts?: { allowOutside?: boolean; extraRoots?: readonly string[] },
):
  | { valid: false; error: string }
  | { valid: true; resolved: string; cwdNorm: string } {
  const resolved = resolve(cwd, relativePath);
  const realCwd = canonicalizePath(cwd);
  const realTarget = canonicalizePath(resolved);
  const cwdNorm = realCwd.endsWith(sep) ? realCwd : realCwd + sep;
  if (opts?.allowOutside) {
    return { valid: true, resolved, cwdNorm };
  }
  const roots = [
    realCwd,
    ...(opts?.extraRoots ?? []).map((root) => canonicalizePath(resolve(cwd, root))),
  ];
  const inside = roots.some((root) => {
    const norm = root.endsWith(sep) ? root : root + sep;
    return realTarget === root || realTarget.startsWith(norm);
  });
  if (!inside) {
    return { valid: false, error: `path escapes workspace: ${relativePath}` };
  }
  return { valid: true, resolved: realTarget, cwdNorm };
}

export function decodeLiteralUnicodeEscapes(s: string): string {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => {
    const cp = parseInt(hex, 16);
    if (
      (cp >= 0x20 && cp <= 0x7e) ||
      cp === 0x0a ||
      cp === 0x0d ||
      cp === 0x09
    ) {
      return String.fromCodePoint(cp);
    }
    return _;
  });
}

export function isBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return true;
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return true;
  let nonPrintable = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) nonPrintable++;
  }
  return sample.length > 0 && nonPrintable / sample.length > 0.3;
}

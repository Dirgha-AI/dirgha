/**
 * Offline unit tests for the IPv6/DNS fail-closed SSRF guard and strict
 * sandbox enforcement. Symlink containment requires host privileges and lives
 * in `url-guard-symlink.e2e.test.ts`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canRestrictWindowsAcl,
  restrictDirectoryPermissions,
  restrictFilePermissions,
  restrictFilePermissionsSync,
  windowsPowerShellModulePath,
  writePrivateFile,
  writePrivateFileSync,
} from "../fs.js";
import {
  assertSafeFetchUrl,
  assertSafeFetchUrlAsync,
  resolveSafeFetchTarget,
  type DnsLookupFn,
} from "../url-guard.js";
import { shellTool } from "../../tools/shell.js";
import type { ToolContext } from "../../tools/registry.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: vi.fn(actual.execFile),
    execFileSync: vi.fn(actual.execFileSync),
  };
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface WindowsAclRule {
  Identity: string;
  Type: string;
  Rights: string;
  Inheritance: string;
  Propagation: string;
  IsInherited: boolean;
}

interface WindowsAclSnapshot {
  Path: string;
  Owner: string;
  Protected: boolean;
  Rules: WindowsAclRule[];
}

function windowsAclSnapshots(paths: readonly string[]): WindowsAclSnapshot[] {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `
$ErrorActionPreference = 'Stop'
$result = @()
foreach ($path in @($env:TEST_ACL_PATHS | ConvertFrom-Json | ForEach-Object { $_ })) {
  $isDirectory = [System.IO.Directory]::Exists($path)
  $sections = [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access
  if ($isDirectory) {
    $acl = [System.IO.Directory]::GetAccessControl($path, $sections)
  } else {
    $acl = [System.IO.File]::GetAccessControl($path, $sections)
  }
  $result += [pscustomobject]@{
    Path = $path
    Owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    Protected = $acl.AreAccessRulesProtected
    Rules = @($acl.Access | ForEach-Object {
      [pscustomobject]@{
        Identity = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
        Type = $_.AccessControlType.ToString()
        Rights = $_.FileSystemRights.ToString()
        Inheritance = $_.InheritanceFlags.ToString()
        Propagation = $_.PropagationFlags.ToString()
        IsInherited = $_.IsInherited
      }
    })
  }
}
ConvertTo-Json -InputObject $result -Depth 5 -Compress
`;
  const output = execFileSync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        TEST_ACL_PATHS: JSON.stringify(paths),
        // Pin the 5.1 module path: a PowerShell 7 parent's PSModulePath makes the
        // 5.1 child load the 7 Microsoft.PowerShell.Security and GetAccessControl
        // fails to bind. Same fix as the Rust adapters.
        PSModulePath: windowsPowerShellModulePath(),
      },
    },
  );
  return JSON.parse(output) as WindowsAclSnapshot[];
}

let cachedWindowsSid: string | undefined;

function currentWindowsSid(): string {
  if (cachedWindowsSid) return cachedWindowsSid;
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const output = execFileSync(join(systemRoot, "System32", "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
  });
  const sid = /S-1-[0-9-]+/.exec(output)?.[0];
  if (!sid) throw new Error("Could not determine the current Windows user SID");
  cachedWindowsSid = sid;
  return sid;
}

function expectPrivateWindowsAcl(path: string, directory: boolean, inherited = false): void {
  const [acl] = windowsAclSnapshots([path]);
  expect(acl.Owner).toBe(currentWindowsSid());
  expect(acl.Protected).toBe(!inherited);
  expect(acl.Rules.map((rule) => rule.Identity).sort()).toEqual([currentWindowsSid(), "S-1-5-18"].sort());
  for (const rule of acl.Rules) {
    expect(rule.Type).toBe("Allow");
    expect(rule.Rights).toBe("FullControl");
    expect(rule.Inheritance).toBe(directory ? "ContainerInherit, ObjectInherit" : "None");
    expect(rule.Propagation).toBe("None");
    expect(rule.IsInherited).toBe(inherited);
  }
}

/**
 * Whether these DACL cases can be judged at all on this host.
 *
 * Pinning PSModulePath (T-226) makes Microsoft.PowerShell.Security load, so the
 * ACL script runs. A separate limit remains: on a volume where the caller holds
 * no WRITE_DAC (an unelevated shell on a secondary drive) SetAccessControl is
 * refused, and a test that asserted it would be reporting the machine rather
 * than the implementation. See canRestrictWindowsAcl.
 */
const WINDOWS_DACL_WRITABLE = process.platform === "win32" && canRestrictWindowsAcl();
if (process.platform === "win32" && !WINDOWS_DACL_WRITABLE) {
  console.warn(
    "url-guard-and-fs: this host refuses SetAccessControl, so the Windows DACL assertions were not judged.",
  );
}

afterEach(() => {
  delete process.env.DIRGHA_ALLOW_PRIVATE_FETCH;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("secret file permissions", () => {
  it.runIf(WINDOWS_DACL_WRITABLE)("removes inherited and unrelated explicit read access on Windows", async () => {
    const filePath = join(makeTempDir("dirgha-acl-"), "secret.txt");
    writeFileSync(filePath, "secret", { mode: 0o600 });
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const icacls = join(systemRoot, "System32", "icacls.exe");
    execFileSync(icacls, [filePath, "/grant:r", "*S-1-5-32-545:(R)"], { stdio: "ignore" });
    execFileSync(icacls, [filePath, "/deny", "*S-1-5-32-546:(R)"], { stdio: "ignore" });
    await restrictFilePermissions(filePath);

    const acl = execFileSync(icacls, [filePath], { encoding: "utf8" });
    expect(acl).not.toContain("BUILTIN\\Users:");
    expect(acl).not.toContain("Everyone:");
    expect(acl).not.toMatch(/\(I\)/);
    expectPrivateWindowsAcl(filePath, false);
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("rehardens when owner-SID verification fails for an exact private DACL", async () => {
    const filePath = join(makeTempDir("dirgha-acl-owner-"), "secret.txt");
    writeFileSync(filePath, "secret", { mode: 0o600 });
    restrictFilePermissionsSync(filePath);
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    let ownerChecks = 0;
    execMock.mockClear();
    execMock.mockImplementation((file, args, options) => {
      if (String(file).toLowerCase().endsWith("powershell.exe") && ownerChecks++ === 0) {
        return JSON.stringify([{ Path: filePath, Valid: false }]);
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      restrictFilePermissionsSync(filePath);
      const calls = execMock.mock.calls;
      expect(calls.some(([, args]) => Array.isArray(args) && args.includes("/save"))).toBe(true);
      expect(calls.some(([, args]) => Array.isArray(args) && args.includes("/setowner"))).toBe(true);
      expect(ownerChecks).toBeGreaterThanOrEqual(2);
      expect(calls.some(([executable]) => String(executable).toLowerCase().endsWith("cmd.exe"))).toBe(false);
    } finally {
      execMock.mockImplementation(actual.execFileSync);
    }
    expectPrivateWindowsAcl(filePath, false);
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("new children inherit only current-user and SYSTEM access", async () => {
    const dir = makeTempDir("dirgha-acl-inherit-");
    await restrictDirectoryPermissions(dir);
    expectPrivateWindowsAcl(dir, true);
    const nested = join(dir, "nested");
    mkdirSync(nested);
    const child = join(nested, "secret.txt");
    writeFileSync(child, "secret", { mode: 0o600 });

    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const icacls = join(systemRoot, "System32", "icacls.exe");
    const whoami = join(systemRoot, "System32", "whoami.exe");
    const identity = execFileSync(whoami, [], { encoding: "utf8" }).trim().toLowerCase();
    const acl = execFileSync(icacls, [child], { encoding: "utf8" });
    const identities = acl.split(/\r?\n/).flatMap((line) =>
      [...line.matchAll(/(?:^|\s)([^:\r\n]+):\(/g)].map((match) => match[1].trim().toLowerCase()),
    );
    expect(identities.sort()).toEqual([identity, "nt authority\\system"].sort());
    expect(acl).toMatch(/\(I\)/);
    expectPrivateWindowsAcl(child, false, true);
  });

  it.runIf(process.platform !== "win32" || WINDOWS_DACL_WRITABLE)("replaces a private file asynchronously without leaving temporary artifacts", async () => {
    const dir = makeTempDir("dirgha-private-async-");
    const filePath = join(dir, "async.key");
    writeFileSync(filePath, "old-secret");
    await writePrivateFile(filePath, "new-secret");

    expect(readFileSync(filePath, "utf8")).toBe("new-secret");
    expect(readdirSync(dir)).toEqual(["async.key"]);
    if (process.platform === "win32") expectPrivateWindowsAcl(filePath, false);
  });

  it.runIf(process.platform !== "win32" || WINDOWS_DACL_WRITABLE)("replaces a private file synchronously without leaving temporary artifacts", () => {
    const dir = makeTempDir("dirgha-private-sync-");
    const filePath = join(dir, "sync.key");
    writeFileSync(filePath, "old-secret");
    writePrivateFileSync(filePath, "new-secret");

    expect(readFileSync(filePath, "utf8")).toBe("new-secret");
    expect(readdirSync(dir)).toEqual(["sync.key"]);
    if (process.platform === "win32") expectPrivateWindowsAcl(filePath, false);
  });

  it.runIf(process.platform !== "win32" || WINDOWS_DACL_WRITABLE)("hardens a newly created private file before renaming it into place", async () => {
    const dir = makeTempDir("dirgha-private-new-");
    const filePath = join(dir, "new.key");
    await writePrivateFile(filePath, "new-secret-π");

    expect(readFileSync(filePath, "utf8")).toBe("new-secret-π");
    expect(readdirSync(dir)).toEqual(["new.key"]);
    if (process.platform === "win32") {
      expectPrivateWindowsAcl(filePath, false);
      const secureCalls = vi.mocked(execFile).mock.calls.filter(([, args, options]) =>
        Array.isArray(args) && args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream") &&
        (options as { env?: NodeJS.ProcessEnv }).env?.DIRGHA_PRIVATE_TARGET === filePath,
      );
      expect(secureCalls).toHaveLength(1);
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("creates a new private file with one secure synchronous operation", () => {
    const dir = makeTempDir("dirgha-private-new-sync-");
    const filePath = join(dir, "new.key");
    writePrivateFileSync(filePath, "new-secret-π");

    expect(readFileSync(filePath, "utf8")).toBe("new-secret-π");
    expect(readdirSync(dir)).toEqual(["new.key"]);
    expectPrivateWindowsAcl(filePath, false);
    const secureCalls = vi.mocked(execFileSync).mock.calls.filter(([, args, options]) =>
      Array.isArray(args) && args.includes("-Command") &&
      String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream") &&
      (options as { env?: NodeJS.ProcessEnv }).env?.DIRGHA_PRIVATE_TARGET === filePath,
    );
    expect(secureCalls).toHaveLength(1);
    const secureArgs = secureCalls[0][1];
    if (!Array.isArray(secureArgs)) throw new Error("Missing secure-write command arguments");
    const script = String(secureArgs[secureArgs.indexOf("-Command") + 1]);
    expect(script.indexOf("Assert-PrivateFileAcl $temp")).toBeLessThan(script.indexOf("$stdin.CopyTo($stream)"));
    expect(script).toContain("MoveFileEx");
    expect(script).not.toContain("[System.IO.File]::Replace");
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("keeps replacement private when the destination ACL changes before publication", async () => {
    const dir = makeTempDir("dirgha-private-race-");
    const filePath = join(dir, "race.key");
    writeFileSync(filePath, "old-secret");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const icacls = join(systemRoot, "System32", "icacls.exe");
    let weakened = false;
    execMock.mockImplementation((file, args, options) => {
      if (
        !weakened &&
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        weakened = true;
        actual.execFileSync(icacls, [filePath, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      writePrivateFileSync(filePath, "new-secret");
      expect(weakened).toBe(true);
      expect(readFileSync(filePath, "utf8")).toBe("new-secret");
      expectPrivateWindowsAcl(filePath, false);
      const acl = actual.execFileSync(icacls, [filePath], { encoding: "utf8" });
      expect(acl).not.toContain("Everyone:");
    } finally {
      execMock.mockImplementation(actual.execFileSync);
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("removes temporary plaintext when the Windows writer is terminated", async () => {
    const dir = makeTempDir("dirgha-private-timeout-");
    const filePath = join(dir, "timeout.key");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    let tempPath: string | undefined;
    execMock.mockImplementation((file, args, options) => {
      if (
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        tempPath = (options as { env?: NodeJS.ProcessEnv }).env?.DIRGHA_PRIVATE_TEMP;
        if (!tempPath) throw new Error("Missing private temporary path");
        writeFileSync(tempPath, "partial-secret", { mode: 0o600 });
        const error = new Error("Windows writer terminated") as NodeJS.ErrnoException;
        error.code = "ETIMEDOUT";
        error.killed = true;
        error.signal = "SIGTERM";
        throw error;
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      expect(() => writePrivateFileSync(filePath, "new-secret")).toThrow("Windows writer terminated");
      expect(tempPath).toBeTruthy();
      expect(() => readFileSync(tempPath!)).toThrow();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      execMock.mockImplementation(actual.execFileSync);
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("removes temporary plaintext when the asynchronous Windows writer times out", async () => {
    const dir = makeTempDir("dirgha-private-async-timeout-");
    const filePath = join(dir, "async-timeout.key");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFile);
    let tempPath: string | undefined;
    execMock.mockImplementation((file, args, options, callback) => {
      if (
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        tempPath = (options as { env?: NodeJS.ProcessEnv }).env?.DIRGHA_PRIVATE_TEMP;
        if (!tempPath) throw new Error("Missing private temporary path");
        writeFileSync(tempPath, "partial-secret", { mode: 0o600 });
        return actual.execFile(
          process.execPath,
          ["-e", "setTimeout(() => {}, 1000)"],
          { ...options, timeout: 50 },
          callback,
        );
      }
      return actual.execFile(file, args, options, callback);
    });
    try {
      await expect(writePrivateFile(filePath, "new-secret")).rejects.toMatchObject({ killed: true });
      expect(tempPath).toBeTruthy();
      expect(() => readFileSync(tempPath!)).toThrow();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      execMock.mockImplementation(actual.execFile);
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("rejects plaintext before writing when the created-file ACL is not private", async () => {
    const dir = makeTempDir("dirgha-private-prewrite-");
    const filePath = join(dir, "prewrite.key");
    const capturePath = join(dir, "capture.bin");
    writeFileSync(filePath, "old-secret");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const icacls = join(systemRoot, "System32", "icacls.exe");
    actual.execFileSync(icacls, [dir, "/grant", "*S-1-1-0:(R)"], { stdio: "ignore" });
    let tempPath: string | undefined;
    execMock.mockImplementation((file, args, options) => {
      if (
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        const commandIndex = args.indexOf("-Command");
        const script = String(args[commandIndex + 1])
          .replace(", $security)", ")")
          .replace(
            "if ([System.IO.File]::Exists($temp)) { [System.IO.File]::Delete($temp) }",
            "if ([System.IO.File]::Exists($temp)) { [System.IO.File]::Copy($temp, $env:DIRGHA_TEST_CAPTURE); [System.IO.File]::Delete($temp) }",
          );
        const modifiedArgs = [...args];
        modifiedArgs[commandIndex + 1] = script;
        const execOptions = options as { env?: NodeJS.ProcessEnv };
        tempPath = execOptions.env?.DIRGHA_PRIVATE_TEMP;
        return actual.execFileSync(file, modifiedArgs, {
          ...execOptions,
          env: { ...execOptions.env, DIRGHA_TEST_CAPTURE: capturePath },
        });
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      expect(() => writePrivateFileSync(filePath, "new-secret")).toThrow("Windows private file ACL verification failed");
      expect(readFileSync(filePath, "utf8")).toBe("old-secret");
      expect(readFileSync(capturePath)).toHaveLength(0);
      expect(tempPath).toBeTruthy();
      expect(() => readFileSync(tempPath!)).toThrow();
    } finally {
      execMock.mockImplementation(actual.execFileSync);
      rmSync(capturePath, { force: true });
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("removes published plaintext when final ACL verification cannot be repaired", async () => {
    const dir = makeTempDir("dirgha-private-final-acl-");
    const filePath = join(dir, "final-acl.key");
    writeFileSync(filePath, "old-secret");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    execMock.mockImplementation((file, args, options) => {
      if (
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        const commandIndex = args.indexOf("-Command");
        const modifiedArgs = [...args];
        modifiedArgs[commandIndex + 1] = String(args[commandIndex + 1])
          .replaceAll("Assert-PrivateFileAcl $target", "throw 'forced final ACL verification failure'");
        return actual.execFileSync(file, modifiedArgs, options);
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      expect(() => writePrivateFileSync(filePath, "new-secret")).toThrow("forced final ACL verification failure");
      expect(() => readFileSync(filePath)).toThrow();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      execMock.mockImplementation(actual.execFileSync);
    }
  });

  it.runIf(WINDOWS_DACL_WRITABLE)("truncates and rehardens plaintext when final cleanup cannot delete the file", async () => {
    const dir = makeTempDir("dirgha-private-delete-failure-");
    const filePath = join(dir, "delete-failure.key");
    writeFileSync(filePath, "old-secret");
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const execMock = vi.mocked(execFileSync);
    execMock.mockImplementation((file, args, options) => {
      if (
        String(file).toLowerCase().endsWith("powershell.exe") &&
        Array.isArray(args) &&
        args.includes("-Command") &&
        String(args[args.indexOf("-Command") + 1]).includes("System.IO.FileStream")
      ) {
        const commandIndex = args.indexOf("-Command");
        const modifiedArgs = [...args];
        modifiedArgs[commandIndex + 1] = String(args[commandIndex + 1])
          .replaceAll("Assert-PrivateFileAcl $target", "throw 'forced final ACL verification failure'")
          .replaceAll("[System.IO.File]::Delete($target)", "throw 'forced deletion failure'");
        return actual.execFileSync(file, modifiedArgs, options);
      }
      return actual.execFileSync(file, args, options);
    });
    try {
      expect(() => writePrivateFileSync(filePath, "new-secret")).toThrow("Windows private file cleanup failed");
      expect(readFileSync(filePath)).toHaveLength(0);
      expectPrivateWindowsAcl(filePath, false);
    } finally {
      execMock.mockImplementation(actual.execFileSync);
    }
  });

  // This one asserts the failure path, so it does not need WRITE_DAC: it must
  // run on any Windows host, including one that cannot rewrite a DACL.
  it.runIf(process.platform === "win32")("fails closed when the Windows ACL tool is unavailable", async () => {
    const filePath = join(makeTempDir("dirgha-acl-error-"), "secret.txt");
    writeFileSync(filePath, "secret");
    const previousSystemRoot = process.env.SystemRoot;
    process.env.SystemRoot = join(tempDirs[tempDirs.length - 1], "missing-system-root");
    try {
      await expect(restrictFilePermissions(filePath)).rejects.toThrow();
      expect(() => restrictFilePermissionsSync(filePath)).toThrow();
    } finally {
      if (previousSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousSystemRoot;
    }
  });
});

describe("SSRF guard (IPv6, IPv4-mapped IPv6, CGNAT, metadata, DNS fail-closed)", () => {
  it("blocks literal loopback, metadata, CGNAT, IPv6 ULA, link-local, and non-http schemes", () => {
    const blockedUrls = [
      "http://127.0.0.1/admin",
      "http://[::1]:8080/",
      "http://[fe80::1]/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://100.64.0.1/internal",
      "http://metadata.google.internal/computeMetadata/v1/",
      "file:///etc/passwd",
    ];
    for (const url of blockedUrls) {
      expect(() => assertSafeFetchUrl(url), `expected blocked: ${url}`).toThrow(/SSRF guard/);
    }
  });

  it("blocks hostnames resolving to IPv6 loopback, link-local, ULA, or IPv4-mapped IPv6 addresses", async () => {
    const cases = [
      { address: "::1", family: 6 },
      { address: "fe80::1", family: 6 },
      { address: "fd00:ec2::254", family: 6 },
      { address: "::ffff:127.0.0.1", family: 6 },
      { address: "::ffff:7f00:1", family: 6 },
      { address: "::ffff:169.254.169.254", family: 6 },
      { address: "100.64.12.34", family: 4 },
    ];
    for (const rec of cases) {
      const lookupFn: DnsLookupFn = async () => [rec];
      await expect(
        assertSafeFetchUrlAsync("https://rebind.example.com/api", lookupFn),
        `expected blocked DNS result ${rec.address}`,
      ).rejects.toThrow(/SSRF guard/);
    }
  });

  it("fails closed when DNS resolution throws an error", async () => {
    const failingLookup: DnsLookupFn = async () => {
      throw new Error("ENOTFOUND");
    };
    await expect(
      assertSafeFetchUrlAsync("https://nonexistent.example.invalid/v1", failingLookup),
    ).rejects.toThrow(/DNS resolution failed.*fail-closed/);
  });

  it("allows public IPv4 and IPv6 addresses", async () => {
    const publicLookup: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ];
    await expect(
      assertSafeFetchUrlAsync("https://api.example.com/v1/gpus", publicLookup),
    ).resolves.toBeUndefined();
  });
});

describe("SSRF guard - T-71 fail-closed DNS and safe-fetch target resolution", () => {
  it("fails closed when DNS returns an empty answer list", async () => {
    const emptyLookup: DnsLookupFn = async () => [];
    await expect(
      assertSafeFetchUrlAsync("https://empty.example.com/v1", emptyLookup),
    ).rejects.toThrow(/returned no addresses.*fail-closed/);
    await expect(
      resolveSafeFetchTarget("https://empty.example.com/v1", emptyLookup),
    ).rejects.toThrow(/returned no addresses/);
  });

  it("fails closed when the resolver returns a non-array", async () => {
    const badLookup = (async () => undefined) as unknown as DnsLookupFn;
    await expect(
      resolveSafeFetchTarget("https://bad.example.com/v1", badLookup),
    ).rejects.toThrow(/returned no addresses/);
  });

  it("rejects a mixed public/private answer and names the private address", async () => {
    const mixedLookup: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(
      resolveSafeFetchTarget("https://mixed.example.com/v1", mixedLookup),
    ).rejects.toThrow(/10\.0\.0\.5 is private \(RFC1918\)/);
  });

  it("blocks NAT64, 6to4 and Teredo spellings of private addresses", async () => {
    const literalBlocked = [
      "http://[64:ff9b::7f00:1]/", // NAT64 -> 127.0.0.1
      "http://[64:ff9b::a9fe:a9fe]/", // NAT64 -> 169.254.169.254
      "http://[2002:7f00:1::]/", // 6to4 -> 127.0.0.1
      "http://[2002:c0a8:0101::]/", // 6to4 -> 192.168.1.1
      "http://[2001:0::1]/", // Teredo
      "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/", // Teredo
    ];
    for (const url of literalBlocked) {
      expect(() => assertSafeFetchUrl(url), `expected blocked: ${url}`).toThrow(/SSRF guard/);
    }

    const dnsBlocked = [
      { address: "64:ff9b::7f00:1", family: 6 },
      { address: "2002:0a00:0001::", family: 6 }, // 6to4 -> 10.0.0.1
      { address: "2001:0::1", family: 6 },
    ];
    for (const rec of dnsBlocked) {
      const lookupFn: DnsLookupFn = async () => [rec];
      await expect(
        resolveSafeFetchTarget("https://tunnel.example.com/v1", lookupFn),
        `expected blocked DNS result ${rec.address}`,
      ).rejects.toThrow(/SSRF guard/);
    }
  });

  it("allows a NAT64/6to4 address whose embedded IPv4 is public", async () => {
    const lookupFn: DnsLookupFn = async () => [
      { address: "64:ff9b::808:808", family: 6 }, // -> 8.8.8.8
      { address: "2002:0808:0808::", family: 6 }, // -> 8.8.8.8
    ];
    await expect(
      resolveSafeFetchTarget("https://public.example.com/v1", lookupFn),
    ).resolves.toEqual({
      hostname: "public.example.com",
      addresses: [
        { address: "64:ff9b::808:808", family: 6 },
        { address: "2002:0808:0808::", family: 6 },
      ],
    });
  });

  it("returns the hostname and only the validated addresses for a public hostname", async () => {
    const lookupFn: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ];
    const target = await resolveSafeFetchTarget("https://api.example.com/v1/gpus", lookupFn);
    expect(target.hostname).toBe("api.example.com");
    expect(target.addresses).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
  });

  it("returns the literal address for a public literal IP without resolving", async () => {
    let called = 0;
    const lookupFn: DnsLookupFn = async () => {
      called += 1;
      return [];
    };
    const v4 = await resolveSafeFetchTarget("https://93.184.216.34/v1", lookupFn);
    expect(v4).toEqual({
      hostname: "93.184.216.34",
      addresses: [{ address: "93.184.216.34", family: 4 }],
    });
    const v6 = await resolveSafeFetchTarget(
      "https://[2606:2800:220:1:248:1893:25c8:1946]/v1",
      lookupFn,
    );
    expect(v6.addresses).toEqual([
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ]);
    expect(called).toBe(0);
  });

  it("still rejects a private literal IP before any resolution", async () => {
    let called = 0;
    const lookupFn: DnsLookupFn = async () => {
      called += 1;
      return [];
    };
    await expect(resolveSafeFetchTarget("http://127.0.0.1/v1", lookupFn)).rejects.toThrow(
      /SSRF guard/,
    );
    await expect(resolveSafeFetchTarget("http://169.254.169.254/v1", lookupFn)).rejects.toThrow(
      /SSRF guard/,
    );
    expect(called).toBe(0);
  });
});

describe("shellTool strict sandbox fail-closed", () => {
  it("refuses execution when sandboxMode is strict and sandbox is null or noop", async () => {
    const cwd = makeTempDir("dirgha-shell-");
    const baseCtx: ToolContext = {
      cwd,
      env: {},
      sessionId: "test-session",
      signal: new AbortController().signal,
      sandbox: null,
      sandboxMode: "strict",
    };

    const resNull = await shellTool.execute({ command: "echo hi" }, baseCtx);
    expect(resNull.isError).toBe(true);
    expect(resNull.content).toContain("Strict sandbox mode refused execution");

    const resNoop = await shellTool.execute(
      { command: "echo hi" },
      {
        ...baseCtx,
        sandbox: {
          platform: "noop",
          available: async () => true,
          exec: async () => {
            throw new Error("should never execute");
          },
        },
      },
    );
    expect(resNoop.isError).toBe(true);
    expect(resNoop.content).toContain("Strict sandbox mode refused execution");
  });
});

describe("windowsPowerShellModulePath (T-226)", () => {
  it("builds the Windows PowerShell 5.1 module path and ignores an inherited PowerShell 7 one", () => {
    const inherited = "C:\\Program Files\\PowerShell\\7\\Modules";
    const modulePath = windowsPowerShellModulePath({
      SystemRoot: "C:\\Windows",
      ProgramFiles: "C:\\Program Files",
      USERPROFILE: "C:\\Users\\dev",
      PSModulePath: inherited,
    });
    const parts = modulePath.split(";");
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe(join("C:\\Users\\dev", "Documents", "WindowsPowerShell", "Modules"));
    expect(parts[1]).toBe(join("C:\\Program Files", "WindowsPowerShell", "Modules"));
    expect(parts[2]).toBe(join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"));
    // The polluted parent value is replaced, not merged: a 5.1 child must not
    // resolve Microsoft.PowerShell.Security from the 7 module directory.
    expect(modulePath).not.toContain(inherited);
  });

  it("falls back to the standard SystemRoot/ProgramFiles and drops a missing USERPROFILE entry", () => {
    const parts = windowsPowerShellModulePath({}).split(";");
    expect(parts).toEqual([
      join("C:\\Program Files", "WindowsPowerShell", "Modules"),
      join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules"),
    ]);
    expect(parts.every((part) => part.length > 0)).toBe(true);
  });
});

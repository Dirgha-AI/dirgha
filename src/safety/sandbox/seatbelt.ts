/**
 * macOS Seatbelt adapter. Wraps the command in `sandbox-exec` with a
 * generated profile that allows reads inside the cwd, allows writes to
 * the declared writablePaths, and gates network access per options.
 */

import { accessSync, constants, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  SandboxAdapter,
  SandboxCapabilities,
  SandboxDescriptor,
  SandboxExecOptions,
  SandboxResult,
} from "./iface.js";
import { runDirect } from "./noop.js";
import { egressReportForTier, effectiveNetworkAllowed } from "./egress.js";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Read-only system runtime a payload needs to exec (the Seatbelt analogue of bwrap's /usr, /bin, /lib binds). */
const SYSTEM_READ_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library",
  "/private/var/db/dyld",
  "/etc",
  "/private/etc",
  "/dev",
] as const;

/** Each path plus its realpath, because Seatbelt matches the resolved vnode path. */
function withRealpaths(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    if (!path) continue;
    out.add(path);
    try {
      out.add(realpathSync(path));
    } catch {
      // Keep the path as given when it cannot be resolved.
    }
  }
  return [...out];
}

/**
 * Directories holding the runtime that will exec the payload.
 *
 * macOS binaries normally live under /usr or /System, but a runtime installed
 * in a toolcache, nvm or ~/.local is invisible under `(deny default)` unless
 * its own directory is readable — the same rule bwrap applies to its binds.
 */
function runtimeReadRoots(opts: SandboxExecOptions): string[] {
  const executables = new Set<string>([process.execPath]);
  const exe = opts.command[0];
  if (exe) executables.add(exe.startsWith("/") ? exe : join(opts.cwd, exe));
  const dirs = new Set<string>();
  for (const executable of executables) {
    for (const path of withRealpaths([executable])) {
      const dir = dirname(path);
      if (dir !== "/") dirs.add(dir);
    }
  }
  return [...dirs];
}

/**
 * Temp roots a runtime needs (the bwrap sandbox mounts a writable tmpfs at
 * /tmp). Node resolves its temp directory at startup and aborts if it cannot
 * read it; writes stay confined to these roots and the declared paths.
 */
function tempRoots(): string[] {
  return withRealpaths([tmpdir(), "/private/tmp", "/tmp"]);
}

const SEATBELT_CAPABILITIES: SandboxCapabilities = {
  fsIsolation: true,
  networkDeny: true,
  pidsCap: false,
  memoryCap: false,
  seccomp: false,
  snapshot: false,
};

export class SeatbeltSandbox implements SandboxAdapter {
  readonly platform = "macos" as const;
  readonly tier = "seatbelt" as const;

  capabilities(): SandboxCapabilities {
    return { ...SEATBELT_CAPABILITIES };
  }

  async describe(): Promise<SandboxDescriptor> {
    let ok = false;
    try {
      accessSync(SANDBOX_EXEC, constants.X_OK);
      ok = true;
    } catch {
      ok = false;
    }
    return {
      tier: "seatbelt",
      available: ok,
      reason: ok
        ? "macOS sandbox-exec available (process-level Seatbelt profile)"
        : `macOS sandbox-exec not found or not executable at ${SANDBOX_EXEC}`,
      capabilities: this.capabilities(),
      egress: egressReportForTier("seatbelt"),
    };
  }

  async available(): Promise<boolean> {
    return (await this.describe()).available;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const profile = buildProfile(opts);
    return runDirect(
      {
        ...opts,
        command: [SANDBOX_EXEC, "-p", profile, ...opts.command],
      },
      "macos",
    );
  }
}

function buildProfile(opts: SandboxExecOptions): string {
  const read = withRealpaths(opts.readOnlyPaths ?? [opts.cwd])
    .map((p) => `(subpath "${escape(p)}")`)
    .join(" ");
  const runtime = runtimeReadRoots(opts)
    .map((p) => `(subpath "${escape(p)}")`)
    .join(" ");
  const system = SYSTEM_READ_ROOTS.map((p) => `(subpath "${escape(p)}")`).join(" ");
  const temp = tempRoots()
    .map((p) => `(subpath "${escape(p)}")`)
    .join(" ");
  const write = withRealpaths(opts.writablePaths ?? [opts.cwd])
    .map((p) => `(subpath "${escape(p)}")`)
    .join(" ");
  // Seatbelt cannot filter destinations: an allowlist request is narrowed to
  // a wholesale deny rather than widening to (allow network*).
  const networkAllowed = effectiveNetworkAllowed(
    "seatbelt",
    opts.networkAllowed,
    opts.egressPolicy,
  );
  const net = networkAllowed ? "(allow network*)" : "(deny network*)";
  return `
(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal)
(allow file-read* (literal "/") ${system}${runtime ? ` ${runtime}` : ""})
(allow file-read* ${read}${temp ? ` ${temp}` : ""})
(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/tty"))
(allow file-write* ${write}${temp ? ` ${temp}` : ""} (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
(allow sysctl-read)
(allow mach-lookup)
${net}
`.trim();
}

function escape(path: string): string {
  if (/[()"\n\r\t]/.test(path)) {
    throw new Error(
      `Seatbelt sandbox path contains unsafe characters: ${path}`,
    );
  }
  return path.replace(/"/g, '\\"');
}

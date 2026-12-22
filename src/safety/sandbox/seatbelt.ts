/**
 * macOS Seatbelt adapter. Wraps the command in `sandbox-exec` with a
 * generated profile that allows reads inside the cwd, allows writes to
 * the declared writablePaths, and gates network access per options.
 */

import { accessSync, constants } from "node:fs";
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
  const read = (opts.readOnlyPaths ?? [opts.cwd])
    .map((p) => `(subpath "${escape(p)}")`)
    .join(" ");
  const write = (opts.writablePaths ?? [opts.cwd])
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
(allow file-read* ${read})
(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/tty"))
(allow file-write* ${write} (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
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

/**
 * Fallback sandbox that runs the command as the current user without
 * isolation. Used when no platform adapter is available; clearly
 * reports platform 'noop' so callers can warn.
 */

import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { EgressPolicyError, egressReportForTier, planEgress } from "./egress.js";
import type {
  SandboxAdapter,
  SandboxCapabilities,
  SandboxDescriptor,
  SandboxExecOptions,
  SandboxResult,
} from "./iface.js";

export interface RunDirectExtras {
  /** Extra inherited fds for hardened wrappers (e.g. bwrap --seccomp FD). */
  extraFds?: Array<{ childFd: number; parentFd: number }>;
  /** Child fd used as bwrap --block-fd; unblocked after onSpawned(). */
  gateFd?: number;
  /** Runs after spawn and before the gate fd is released. */
  onSpawned?: (pid: number | undefined) => void;
}

const NOOP_CAPABILITIES: SandboxCapabilities = {
  fsIsolation: false,
  networkDeny: false,
  pidsCap: false,
  memoryCap: false,
  seccomp: false,
  snapshot: false,
};

export class NoopSandbox implements SandboxAdapter {
  readonly platform = "noop" as const;
  readonly tier = "off" as const;

  async available(): Promise<boolean> {
    return true;
  }

  capabilities(): SandboxCapabilities {
    return { ...NOOP_CAPABILITIES };
  }

  async describe(): Promise<SandboxDescriptor> {
    return {
      tier: "off",
      available: true,
      reason: "no containment: explicit pass-through adapter (never accepted for auto/strict)",
      capabilities: this.capabilities(),
      egress: egressReportForTier("off"),
    };
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    // A pass-through adapter cannot narrow anything, so an allowlist request
    // that would need narrowing is refused rather than run with open network.
    const plan = planEgress({
      tier: "off",
      networkAllowed: opts.networkAllowed,
      policy: opts.egressPolicy,
    });
    if (plan.narrowed) {
      throw new EgressPolicyError(
        "NoopSandbox cannot enforce an egress policy: it runs with no containment. Refusing rather than running with unrestricted network.",
      );
    }
    return runDirect(opts, "noop");
  }
}

export async function runDirect(
  opts: SandboxExecOptions & RunDirectExtras,
  platform: "noop" | "macos" | "linux" | "linux-bwrap" | "windows" | "container",
): Promise<SandboxResult> {
  // Cancellation requested before we start must not spawn a child at all.
  // AbortSignal never fires 'abort' retroactively, so an already-aborted signal
  // used to be ignored: the child ran to completion, bounded only by timeoutMs.
  // Refuse before creating it. Callers (shell.ts) catch this and surface it as a
  // normal error result.
  if (opts.signal?.aborted) {
    const err = new Error("Sandbox execution refused: the abort signal was already set before start");
    err.name = "AbortError";
    throw err;
  }
  return new Promise((resolve) => {
    const stdio: unknown[] = ["ignore", "pipe", "pipe"];
    const setStdio = (idx: number, value: unknown): void => {
      while (stdio.length <= idx) stdio.push("ignore");
      stdio[idx] = value;
    };
    for (const extra of opts.extraFds ?? []) {
      setStdio(extra.childFd, extra.parentFd);
    }
    if (opts.gateFd !== undefined) setStdio(opts.gateFd, "pipe");

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.command[0], opts.command.slice(1), {
        cwd: opts.cwd,
        env: opts.env,
        stdio: stdio as never,
        // Own process group on POSIX so a timeout or abort reaps the whole
        // tree (Seatbelt and the no-op adapter have no PID namespace), not
        // just the wrapper process.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      for (const extra of opts.extraFds ?? []) {
        try {
          closeSync(extra.parentFd);
        } catch {
          /* ignore */
        }
      }
      resolve({
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: -1,
        timedOut: false,
        platform,
      });
      return;
    }

    for (const extra of opts.extraFds ?? []) {
      try {
        closeSync(extra.parentFd);
      } catch {
        /* ignore */
      }
    }

    // Move the spawned process into its cgroup (or perform any other
    // post-spawn hook) BEFORE releasing bwrap's --block-fd gate.
    try {
      opts.onSpawned?.(child.pid);
    } finally {
      if (opts.gateFd !== undefined) {
        const gate = (child as unknown as { stdio?: Array<{ write?: (s: string) => void; end?: () => void } | null> })
          .stdio?.[opts.gateFd];
        try {
          gate?.write?.("1");
          gate?.end?.();
        } catch {
          /* ignore */
        }
      }
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;

    const killTree = (): void => {
      if (process.platform !== "win32" && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The group is gone; fall back to the direct child handle.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);

    if (opts.signal) {
      const onAbort = (): void => {
        killTree();
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (child.stdout) child.stdout.on("data", (buf) => stdout.push(buf));
    if (child.stderr) child.stderr.on("data", (buf) => stderr.push(buf));
    child.on("error", () => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(
          stdout as unknown as readonly Uint8Array[],
        ).toString("utf8"),
        stderr: Buffer.concat(
          stderr as unknown as readonly Uint8Array[],
        ).toString("utf8"),
        exitCode: -1,
        timedOut,
        platform,
      });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(
          stdout as unknown as readonly Uint8Array[],
        ).toString("utf8"),
        stderr: Buffer.concat(
          stderr as unknown as readonly Uint8Array[],
        ).toString("utf8"),
        exitCode: code ?? -1,
        timedOut,
        platform,
      });
    });
  });
}

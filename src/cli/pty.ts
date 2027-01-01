/**
 * PTY shell primitives for the CLI.
 *
 * Programs that check `isatty` (colour output, progress bars, pagers,
 * full-screen editors) and interactive job control need a real terminal.
 * Node has no portable PTY API, so `dirgha shell` delegates to the platform
 * utility that already owns one:
 *
 *   linux  → `script -qefc "<command>" /dev/null`   (util-linux)
 *   darwin → `script -q /dev/null /bin/sh -c "<command>"`
 *   win32  → no PTY wrapper (ConPTY is not reachable from Node), so the
 *            command runs through `cmd.exe` and the plan reports `pty: false`.
 *
 * When the wrapper binary is missing, the plan falls back to `/bin/sh -c`
 * with `pty: false` rather than pretending a terminal was allocated.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, fstatSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface PtyPlan {
  readonly command: string;
  readonly args: readonly string[];
  /** True when the spawned process runs under a pseudo-terminal. */
  readonly pty: boolean;
  readonly reason?: string;
}

export interface PtyResult {
  readonly exitCode: number | null;
  readonly pty: boolean;
  readonly output: string;
}

const POSIX_SHELL = "/bin/sh";

export function defaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return env.ComSpec || "cmd.exe";
  return env.SHELL?.trim() || POSIX_SHELL;
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return undefined;
}

/** Build the spawn plan that runs `command` inside a pseudo-terminal when the host allows it. */
export function planPty(
  command: string,
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): PtyPlan {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  if (platform === "win32") {
    return {
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
      pty: false,
      reason: "no_pty_on_windows",
    };
  }

  const script = findOnPath("script", env);
  if (!script) {
    return { command: POSIX_SHELL, args: ["-c", command], pty: false, reason: "script_not_found" };
  }
  if (platform === "darwin") {
    return { command: script, args: ["-q", "/dev/null", POSIX_SHELL, "-c", command], pty: true };
  }
  return { command: script, args: ["-qefc", command, "/dev/null"], pty: true };
}

export interface RunPtyOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Collect the child's output instead of inheriting our stdout/stderr. */
  capture?: boolean;
  timeoutMs?: number;
}

/**
 * Whether fd 0 is a socket or unusable.
 *
 * BSD `script` calls tcgetattr on stdin and rejects a socket with ENOTSUP
 * ("Operation not supported on socket") rather than treating it as a missing
 * terminal, which exits 1 for every wrapped command. Captured runs therefore
 * give the wrapper `/dev/null` as stdin instead of a descriptor it cannot
 * inspect; a real terminal, pipe or `/dev/null` is still handed through.
 */
function stdinIsSocket(): boolean {
  try {
    return fstatSync(0).isSocket();
  } catch {
    return true;
  }
}

/** Spawn a `planPty` plan and resolve with its exit code (and output when capturing). */
export function runPty(plan: PtyPlan, opts: RunPtyOptions = {}): Promise<PtyResult> {
  return new Promise((resolve) => {
    const capture = opts.capture === true;
    const child = spawn(plan.command, [...plan.args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: capture ? [stdinIsSocket() ? "ignore" : "inherit", "pipe", "pipe"] : "inherit",
    });

    let output = "";
    if (capture) {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
    }

    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs);
    }

    const settle = (exitCode: number | null): void => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode, pty: plan.pty, output });
    };

    child.on("error", () => settle(null));
    child.on("close", (code) => settle(code));
  });
}

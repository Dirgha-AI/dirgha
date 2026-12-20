/**
 * Language-server transport abstraction.
 *
 * The manager never spawns processes directly: it asks an injectable
 * launcher for an `LspTransport`. The default launcher spawns a child
 * process with a sanitised environment; tests can inject an in-process
 * transport or a launcher that points at a fixture script.
 *
 * stderr from a language server is captured into a small bounded tail
 * instead of being forwarded to dirgha's stderr. A noisy or broken
 * server therefore cannot spam the user's terminal.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { safeEnvironment } from "../utils/env.js";

export interface LspLaunchSpec {
  serverId: string;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export interface LspTransport {
  write(data: string): void;
  onData(listener: (chunk: Buffer | string) => void): void;
  onExit(
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  onError(listener: (err: Error) => void): void;
  kill(): void;
  /** Last bounded slice of stderr, for debugging only. */
  stderrTail?(): string;
}

export type LspLauncher = (
  spec: LspLaunchSpec,
) => LspTransport | Promise<LspTransport>;

const STDERR_TAIL_LIMIT = 2048;

/** Wrap an already-spawned ChildProcess as a transport. */
export function childProcessTransport(proc: ChildProcess): LspTransport {
  let stderrTail = "";
  if (proc.stderr) {
    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrTail = (
        stderrTail + chunk.toString()
      ).slice(-STDERR_TAIL_LIMIT);
    });
  }
  let exitListener:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  let exitFired = false;
  const fireExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitFired) return;
    exitFired = true;
    exitListener?.(code, signal);
  };
  // If the process exits before a listener is attached, replay on attach.
  proc.on("exit", (code, signal) => fireExit(code, signal));

  return {
    write(data: string): void {
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(data);
        }
      } catch {
        /* broken pipe surfaces through exit/error handlers */
      }
    },
    onData(listener): void {
      proc.stdout?.on("data", listener);
    },
    onExit(listener): void {
      exitListener = listener;
      if (exitFired) {
        // Already exited; notify on next tick so the caller can finish
        // wiring its other handlers first.
        queueMicrotask(() => listener(null, null));
      }
    },
    onError(listener): void {
      proc.on("error", listener);
    },
    kill(): void {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    },
    stderrTail(): string {
      return stderrTail;
    },
  };
}

/** Default launcher: spawn the configured command with piped stdio. */
export const spawnLspTransport: LspLauncher = (spec: LspLaunchSpec) => {
  const proc = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...safeEnvironment(), ...(spec.env ?? {}) },
    windowsHide: true,
  });
  return childProcessTransport(proc);
};


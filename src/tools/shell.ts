/**
 * Shell command execution.
 *
 * Runs through a sandbox adapter when the sandbox policy is enabled
 * (config/CLI/env, default off) and FAILS CLOSED — refusing to spawn —
 * when enabled but no real platform sandbox is available; otherwise
 * spawns a child process directly. Output is captured with a
 * byte cap; on overflow we truncate and indicate the remaining size so
 * the model does not misread a capped stream as a complete one.
 *
 * Platform routing (1.13.0):
 *   posix → spawn('/bin/sh', ['-c', command])
 *   win32 → prefer pwsh > powershell > cmd.exe via env detection;
 *           fall back to cmd if PowerShell isn't on PATH. PowerShell
 *           handles quoting + UTF-8 + multi-line scripts more cleanly
 *           than cmd.exe's relic Windows-95 parser.
 *
 * Streaming mode (1.14.0):
 *   When `streamOutput: true` is passed, each stdout/stderr chunk is
 *   forwarded to `ctx.onProgress` as it arrives so the TUI can display
 *   live output. Accumulated output is still returned in the final
 *   ToolResult for the model. Backwards-compatible: default is false.
 */

import { spawn, execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { canonicalizePath } from "../utils/fs.js";
import {
  isSandboxEnabled,
  policyFromContext,
  sandboxReady,
  sandboxRefusal,
} from "../safety/sandbox/policy.js";
import { runCommandThroughRunner } from "../runner/agent-bridge.js";
import { buildSandboxEnv } from "../safety/sandbox/secrets.js";
import { exitCodeFromSignal, interpretExitCode } from "./exit-codes.js";

const execFileAsync = promisify(execFile);

interface Input {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Stream output chunks via onProgress as they arrive (default: false). */
  streamOutput?: boolean;
}

/** Cached PowerShell executable detection (probed async at first use). */
let cachedWindowsShell: {
  cmd: string;
  args: (script: string) => string[];
} | null = null;
let windowsShellPromise: Promise<{
  cmd: string;
  args: (script: string) => string[];
}> | null = null;

async function resolveWindowsShell(): Promise<{
  cmd: string;
  args: (script: string) => string[];
}> {
  if (cachedWindowsShell) return cachedWindowsShell;
  if (!windowsShellPromise) {
    windowsShellPromise = (async () => {
      for (const exe of ["pwsh", "powershell"]) {
        try {
          await execFileAsync(exe, ["-NoLogo", "-Command", "exit 0"], {
            timeout: 3000,
          });
          cachedWindowsShell = {
            cmd: exe,
            args: (script: string): string[] => [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-OutputFormat",
              "Text",
              "-Command",
              script,
            ],
          };
          return cachedWindowsShell;
        } catch {}
      }
      cachedWindowsShell = {
        cmd: process.env.ComSpec ?? "cmd.exe",
        args: (script: string): string[] => ["/d", "/s", "/c", script],
      };
      return cachedWindowsShell;
    })();
  }
  return windowsShellPromise;
}

interface Output {
  exitCode: number;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  /** Present when the command ran through the durable runner (UN7). */
  runId?: string;
}

/** Default shell timeout: 10 minutes. A stall guard, not a model suggestion. */
export const SHELL_DEFAULT_TIMEOUT_MS = 600_000;
/** setTimeout's maximum delay; larger explicit values are capped here. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_OUTPUT_BYTES = 32 * 1024; // 32 KB — keeps 2 shell calls per context window

/**
 * Resolve the shell timeout. Omitted → the 600 s default. An explicit value
 * is authoritative: it is honoured even when larger than the default (capped
 * only at the timer limit), and non-finite or non-positive values are
 * rejected rather than silently replaced.
 */
export function resolveShellTimeoutMs(
  raw: unknown,
): { timeoutMs: number; explicit: boolean } | { error: string } {
  if (raw === undefined || raw === null) {
    return { timeoutMs: SHELL_DEFAULT_TIMEOUT_MS, explicit: false };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return { error: "timeoutMs must be a positive finite number of milliseconds" };
  }
  return { timeoutMs: Math.min(Math.floor(raw), MAX_TIMER_MS), explicit: true };
}

export const shellTool: Tool = {
  name: "shell",
  description:
    process.platform === "win32"
      ? "Execute a shell command via PowerShell (or cmd.exe fallback). Returns stdout, stderr, and exit code. The host is Windows: prefer PowerShell-style commands (Get-ChildItem, Where-Object, Select-String) over POSIX (ls, grep). For maximum portability use cross-platform tools (node, npm, git, python). Long-running commands time out (default 10 minutes; pass timeoutMs to change)."
      : "Execute a shell command via /bin/sh. Returns stdout, stderr, and exit code. Long-running commands time out (default 10 minutes; pass timeoutMs to change).",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      timeoutMs: {
        type: "integer",
        minimum: 1000,
        description:
          "Hard timeout in milliseconds (default 600 000). An explicit value is " +
          "honoured even above the default; 900 000 is an advisory maximum. On " +
          "expiry the child receives SIGTERM then SIGKILL after 2 s.",
      },
      streamOutput: {
        type: "boolean",
        description:
          "When true, forward each output chunk to the progress bus so the " +
          "TUI can display live output while the command runs. " +
          "Accumulated output is still returned in the final result. " +
          "Default: false.",
      },
    },
    required: ["command"],
  },
  timeoutMs: SHELL_DEFAULT_TIMEOUT_MS,
  resolveTimeoutMs: (rawInput) => {
    const resolved = resolveShellTimeoutMs((rawInput as Input | undefined)?.timeoutMs);
    // Give the tool's own timer a small grace so its clean timeout result
    // wins over the executor's abort race.
    return ("timeoutMs" in resolved ? resolved.timeoutMs : SHELL_DEFAULT_TIMEOUT_MS) + 5_000;
  },
  requiresApproval: () => true,
  async execute(rawInput: unknown, ctx): Promise<ToolResult<Output>> {
    const input = rawInput as Input;
    const cwd = input.cwd ?? ctx.cwd;
    const resolvedTimeout = resolveShellTimeoutMs(input.timeoutMs);
    if ("error" in resolvedTimeout) {
      return { content: resolvedTimeout.error, isError: true };
    }
    const timeoutMs = resolvedTimeout.timeoutMs;
    const streamOutput = input.streamOutput ?? false;

    {
      const resolvedCwd = canonicalizePath(resolve(cwd));
      const resolvedCtx = canonicalizePath(resolve(ctx.cwd));
      const baseSep = resolvedCtx.endsWith(sep) ? resolvedCtx : resolvedCtx + sep;
      if (resolvedCwd !== resolvedCtx && !resolvedCwd.startsWith(baseSep)) {
        return { content: `cwd escapes workspace: ${cwd}`, isError: true };
      }
    }

    // Durable runner routing (UN7): opt-in through DIRGHA_DURABLE_RUNNER=1
    // or an explicitly injected runner. When present it owns execution
    // (and its own sandbox adapter); the direct/sandbox paths below are
    // unchanged otherwise.
    if (ctx.runner) {
      const command =
        process.platform === "win32"
          ? [
              (await resolveWindowsShell()).cmd,
              ...(await resolveWindowsShell()).args(input.command),
            ]
          : ["/bin/sh", "-c", input.command];
      try {
        // Brokered secrets: the runner journals every env value it treats
        // as secret as `[redacted]` and keeps the live value in memory for
        // this process only. Grants are per invocation, so the names come
        // from this call's resolve report and never from another session.
        const report = ctx.secretBroker
          ? ctx.secretBroker.resolveReport(ctx.sessionId, ctx.invocationId ?? "")
          : undefined;
        const env = buildSandboxEnv({
          baseEnv: ctx.env,
          broker: ctx.secretBroker,
          sessionId: ctx.sessionId,
          invocationId: ctx.invocationId,
        });
        const result = await runCommandThroughRunner(ctx.runner, {
          command,
          cwd,
          env,
          ...(report && report.granted.length > 0 ? { secretEnvKeys: report.granted } : {}),
          timeoutMs,
          signal: ctx.signal,
        });
        const cap = (text: string): string =>
          text.length > MAX_OUTPUT_BYTES ? text.slice(0, MAX_OUTPUT_BYTES) : text;
        const stdout = cap(result.stdout);
        const stderr = cap(result.stderr);
        const truncated =
          stdout.length < result.stdout.length || stderr.length < result.stderr.length;
        const label = `[runner: durable/${result.status}]`;
        const interpretation = interpretExitCode(input.command, result.exitCode);
        const semanticNote =
          !result.timedOut && !interpretation.isError && interpretation.message
            ? ` (${interpretation.message})`
            : "";
        const content =
          [
            label,
            stdout && `STDOUT:\n${stdout}`,
            stderr && `STDERR:\n${stderr}`,
            `Exit: ${result.exitCode}${result.timedOut ? " (timeout)" : ""}${semanticNote}`,
            truncated && "(output truncated)",
          ]
            .filter(Boolean)
            .join("\n\n") || label;
        return {
          content,
          isError: result.timedOut || interpretation.isError,
          data: {
            exitCode: result.exitCode,
            stdoutBytes: stdout.length,
            stderrBytes: stderr.length,
            truncated,
            runId: result.runId,
          },
          metadata: {
            timeoutMs,
            explicitTimeout: resolvedTimeout.explicit,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(!interpretation.isError && interpretation.message
              ? { semanticExit: interpretation.message }
              : {}),
          },
        };
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // Never echo a brokered secret back if a runner, child or journal
        // error path quoted it.
        const msg = ctx.secretBroker ? ctx.secretBroker.redact(raw) : raw;
        return { content: `Durable runner failed: ${msg}`, isError: true };
      }
    }

    // Sandbox routing — the resolved policy (config `sandbox` +
    // `sandboxNetworkAllowed`, `--sandbox[=...]` CLI flags,
    // DIRGHA_SANDBOX_MODE/DIRGHA_SANDBOX_NETWORK, or the /sandbox slash
    // command) decides. When enabled ("auto" or "strict") the command
    // is forwarded to the platform sandbox adapter (bubblewrap/Landlock
    // on Linux, Seatbelt on macOS; Windows has no containment helper yet
    // and its adapter always refuses) so the child can only write inside
    // `cwd`, and network is denied unless the policy explicitly opted
    // in. An enabled policy FAILS CLOSED: with no real adapter available
    // the command is refused — it is never spawned directly. Only the
    // default "off" policy takes the direct-spawn path below.
    const sandbox = ctx.sandbox;
    const policy = policyFromContext(ctx);

    if (isSandboxEnabled(policy) && !(await sandboxReady(sandbox))) {
      return { content: sandboxRefusal(policy, sandbox), isError: true };
    }

    const sandboxActive = isSandboxEnabled(policy) && sandbox !== null;
    if (sandboxActive && sandbox !== null) {
      const cmd =
        process.platform === "win32"
          ? (await resolveWindowsShell()).args(input.command)
          : ["/bin/sh", "-c", input.command];
      const fullCmd =
        process.platform === "win32"
          ? [(await resolveWindowsShell()).cmd, ...cmd]
          : cmd;
      try {
        const result = await sandbox.exec({
          command: fullCmd,
          cwd,
          // Base env is the executor's scrubbed env (safeEnvironment() by
          // default, or the caller's injection). Brokered secrets are
          // merged in only when granted to THIS invocation; with no grant
          // the child sees exactly the scrubbed base env. The direct-spawn
          // path below intentionally never consults the broker.
          env: buildSandboxEnv({
            baseEnv: ctx.env,
            broker: ctx.secretBroker,
            sessionId: ctx.sessionId,
            invocationId: ctx.invocationId,
          }),
          writablePaths: [cwd],
          networkAllowed: policy.networkAllowed,
          timeoutMs,
          signal: ctx.signal,
        });
        const stdout = result.stdout.length > MAX_OUTPUT_BYTES
          ? result.stdout.slice(0, MAX_OUTPUT_BYTES)
          : result.stdout;
        const stderr = result.stderr.length > MAX_OUTPUT_BYTES
          ? result.stderr.slice(0, MAX_OUTPUT_BYTES)
          : result.stderr;
        const truncated =
          result.stdout.length > MAX_OUTPUT_BYTES ||
          result.stderr.length > MAX_OUTPUT_BYTES;
        const sandboxLabel = `[sandbox: ${result.platform}/${policy.mode}]`;
        const interpretation = interpretExitCode(input.command, result.exitCode);
        const semanticNote =
          !result.timedOut && !interpretation.isError && interpretation.message
            ? ` (${interpretation.message})`
            : "";
        const content =
          [
            sandboxLabel,
            stdout && `STDOUT:\n${stdout}`,
            stderr && `STDERR:\n${stderr}`,
            `Exit: ${result.exitCode}${result.timedOut ? " (timeout)" : ""}${semanticNote}`,
            truncated && "(output truncated)",
          ]
            .filter(Boolean)
            .join("\n\n") || sandboxLabel;
        return {
          content,
          isError: result.timedOut || interpretation.isError,
          data: {
            exitCode: result.exitCode,
            stdoutBytes: stdout.length,
            stderrBytes: stderr.length,
            truncated,
          },
          metadata: {
            timeoutMs,
            explicitTimeout: resolvedTimeout.explicit,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(!interpretation.isError && interpretation.message
              ? { semanticExit: interpretation.message }
              : {}),
          },
        };
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        // Never echo a brokered secret back if a child or adapter quoted it.
        const msg = ctx.secretBroker ? ctx.secretBroker.redact(raw) : raw;
        return {
          content: `Sandbox exec failed (${policy.mode}): ${msg}`,
          isError: true,
        };
      }
    }

    const child =
      process.platform === "win32"
        ? (async () => {
            const shell = await resolveWindowsShell();
            return spawn(shell.cmd, shell.args(input.command), {
              cwd,
              env: ctx.env,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
            });
          })()
        : spawn("/bin/sh", ["-c", input.command], {
            cwd,
            env: ctx.env,
            stdio: ["pipe", "pipe", "pipe"],
            detached: true, // own process group — kill(-pgid) reaches piped descendants
          });

    const childProcess = await (child instanceof Promise
      ? child
      : Promise.resolve(child));

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;

    let totalBytes = 0;

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const onData =
      (
        chunks: Buffer[],
        decoder: StringDecoder,
        trackBytes: (n: number) => void,
        label: "STDOUT" | "STDERR",
      ) =>
      (buf: Buffer) => {
        const remaining = MAX_OUTPUT_BYTES - totalBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        const slice =
          buf.length <= remaining ? buf : buf.subarray(0, remaining);
        chunks.push(slice);
        totalBytes += slice.length;
        trackBytes(slice.length);
        if (buf.length > remaining) truncated = true;
        const text = decoder.write(slice);
        if (text.trim().length > 0) {
          // In streaming mode forward every non-empty chunk immediately;
          // in non-streaming mode the existing behaviour is preserved
          // (progress is still emitted so the TUI spinner stays alive,
          // but callers that don't pass onProgress see no difference).
          if (streamOutput) {
            ctx.onProgress?.(
              label === "STDERR" ? `[stderr] ${text.trimEnd()}` : text.trimEnd(),
            );
          } else {
            ctx.onProgress?.(text.trimEnd());
          }
        }
      };

    childProcess.stdout.on(
      "data",
      onData(stdoutChunks, stdoutDecoder, (n) => {
        stdoutBytes += n;
      }, "STDOUT"),
    );
    childProcess.stderr.on(
      "data",
      onData(stderrChunks, stderrDecoder, (n) => {
        stderrBytes += n;
      }, "STDERR"),
    );

    /**
     * Terminate the child. Kills the entire process group (via -pgid) so
     * piped commands (sh -c "curl … | jq …") don't orphan descendants.
     *
     * Grace period: 250 ms on user abort (ESC feels instant), 2 s on
     * timeout (child may be mid-network-call, needs a moment to flush).
     */
    const killChild = (reason: "abort" | "timeout"): void => {
      const pid = childProcess.pid;
      if (!pid) return;
      if (process.platform === "win32") {
        // Windows has no POSIX negative-PGID kill; use taskkill /T /F to reap the whole tree.
        try {
          spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).unref();
        } catch {
          try {
            childProcess.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
        return;
      }
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        /* already gone */
      }
      const graceMs = reason === "abort" ? 250 : 2_000;
      const killTimer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }, graceMs);
      killTimer.unref();
    };

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChild("timeout");
    }, timeoutMs);

    const onAbort = (): void => {
      killChild("abort");
    };
    if (ctx.signal) {
      ctx.signal.addEventListener("abort", onAbort, { once: true });
    }

    const exitCode: number = await new Promise((resolveExit) => {
      childProcess.once("error", () => resolveExit(-1));
      childProcess.once("close", (code, signal) =>
        resolveExit(code ?? exitCodeFromSignal(signal) ?? -1),
      );
    });
    clearTimeout(timer);
    if (ctx.signal) {
      ctx.signal.removeEventListener("abort", onAbort);
    }

    const stdout = Buffer.concat(
      stdoutChunks as unknown as readonly Uint8Array[],
    ).toString("utf8");
    const stderr = Buffer.concat(
      stderrChunks as unknown as readonly Uint8Array[],
    ).toString("utf8");
    const interpretation = interpretExitCode(input.command, exitCode);
    const semanticNote =
      !timedOut && !interpretation.isError && interpretation.message
        ? ` (${interpretation.message})`
        : "";
    const timeoutNote = timedOut ? ` (timeout after ${timeoutMs}ms)` : "";
    const banner = `exit=${exitCode}${timeoutNote}${semanticNote}${truncated ? " [output truncated]" : ""}`;
    const body = [
      banner,
      stdout.length > 0 ? `STDOUT:\n${stdout}` : "",
      stderr.length > 0 ? `STDERR:\n${stderr}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      content: body.length > 0 ? body : banner,
      data: { exitCode, stdoutBytes, stderrBytes, truncated },
      isError: timedOut || interpretation.isError,
      metadata: {
        timeoutMs,
        explicitTimeout: resolvedTimeout.explicit,
        ...(timedOut ? { timedOut: true } : {}),
        ...(!interpretation.isError && interpretation.message
          ? { semanticExit: interpretation.message }
          : {}),
      },
    };
  },
};

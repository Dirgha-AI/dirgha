/**
 * Remote host transport adapter for the durable runner (Wave 4).
 *
 * A transport takes a validated target and one command, and returns a bounded
 * observation. `SshTransport` is the first implementation: it spawns the local
 * OpenSSH client (`ssh`) with `shell: false`, ignores the user's ssh_config
 * (`-F` null device), forces strict host-key checking by default, disables
 * password/keyboard-interactive auth, agent forwarding and local commands, and
 * bounds output and wall-clock time. Identity files are passed as `-i` path
 * references only; key material is never read or copied.
 *
 * Missing ssh binary is reported honestly as `ssh_unavailable` rather than
 * pretending a command ran. The loopback `dirgha-hostd` path in
 * `src/tools/host-exec.ts` is untouched.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Readable, Writable } from "node:stream";

export const DEFAULT_REMOTE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_REMOTE_MAX_OUTPUT_CHARS = 200_000;
export const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;

const SAFE_HOST = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/;
const SAFE_USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SAFE_PROXY_JUMP = /^[A-Za-z0-9_.:@,\[\]-]+$/;

export interface RemoteTarget {
  host: string;
  port?: number;
  user?: string;
  identityFile?: string;
  proxyJump?: string;
  knownHostsFile?: string;
  /** Strict by default. `accept-new` pins a first-seen key but still refuses changes. */
  hostKeyChecking?: "yes" | "accept-new";
}

export interface RemoteCommandRequest {
  target: RemoteTarget;
  command: string;
  stdin?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
}

export interface RemoteCommandResult {
  /** Exit status from the remote command / ssh client, or null when it did not exit. */
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  errorClass?: string;
  error?: string;
}

export interface HostTransport {
  readonly name: string;
  run(request: RemoteCommandRequest): Promise<RemoteCommandResult>;
}

export interface RemoteCommandPolicy {
  /** When set, the command's first token must be one of these. */
  allowedCommands?: readonly string[];
  /** Commands matching any pattern are refused. */
  denyPatterns?: readonly RegExp[];
  /** Maximum command length in characters (default 65,536). */
  maxCommandLength?: number;
}

export type CommandPolicyResult = { allowed: true } | { allowed: false; reason: string };

export function checkRemoteCommand(
  command: unknown,
  policy: RemoteCommandPolicy = {},
): CommandPolicyResult {
  if (typeof command !== "string" || command.trim().length === 0) {
    return { allowed: false, reason: "command_required" };
  }
  if (command.includes("\0")) {
    return { allowed: false, reason: "command_contains_nul" };
  }
  const maxLength = policy.maxCommandLength ?? 65_536;
  if (command.length > maxLength) {
    return { allowed: false, reason: "command_too_long" };
  }
  if (policy.denyPatterns) {
    for (const pattern of policy.denyPatterns) {
      if (pattern.test(command)) return { allowed: false, reason: "command_denied_by_policy" };
    }
  }
  if (policy.allowedCommands && policy.allowedCommands.length > 0) {
    const firstToken = command.trim().split(/\s+/)[0] ?? "";
    if (!policy.allowedCommands.includes(firstToken)) {
      return { allowed: false, reason: "command_not_allowlisted" };
    }
  }
  return { allowed: true };
}

function validatePathRef(value: unknown, label: string): string | null {
  if (typeof value !== "string") return `${label}_invalid`;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return `${label}_invalid`;
  if (/[\0\r\n]/.test(trimmed)) return `${label}_invalid`;
  if (trimmed.startsWith("-")) return `${label}_invalid`;
  return null;
}

/** Return a reason code when the target is unsafe or malformed, else null. */
export function validateRemoteTarget(target: RemoteTarget): string | null {
  if (!target || typeof target !== "object") return "target_required";
  if (typeof target.host !== "string" || target.host.trim().length === 0) return "host_required";
  const host = target.host.trim();
  if (host.length > 255 || !SAFE_HOST.test(host)) return "invalid_host";
  if (target.port !== undefined) {
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) return "invalid_port";
  }
  if (target.user !== undefined) {
    if (typeof target.user !== "string" || !SAFE_USER.test(target.user)) return "invalid_user";
  }
  if (target.identityFile !== undefined) {
    if (
      typeof target.identityFile === "string" &&
      (/private\s+key/i.test(target.identityFile) || target.identityFile.includes("BEGIN "))
    ) {
      return "key_material_rejected";
    }
    const problem = validatePathRef(target.identityFile, "identity_file");
    if (problem) return problem;
  }
  if (target.knownHostsFile !== undefined) {
    const problem = validatePathRef(target.knownHostsFile, "known_hosts_file");
    if (problem) return problem;
  }
  if (target.proxyJump !== undefined) {
    if (
      typeof target.proxyJump !== "string" ||
      target.proxyJump.length > 512 ||
      !SAFE_PROXY_JUMP.test(target.proxyJump.trim())
    ) {
      return "invalid_proxy_jump";
    }
  }
  if (
    target.hostKeyChecking !== undefined &&
    target.hostKeyChecking !== "yes" &&
    target.hostKeyChecking !== "accept-new"
  ) {
    return "invalid_host_key_checking";
  }
  return null;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${homedir()}${path.slice(1)}`;
  return path;
}

export interface SshInvocation {
  file: string;
  args: string[];
}

export interface BuildSshInvocationOptions {
  sshBinary?: string;
  platform?: NodeJS.Platform;
  nullConfigFile?: string;
  connectTimeoutSeconds?: number;
}

/**
 * Build the exact argv for one ssh invocation. The user's ssh_config is
 * bypassed with `-F` pointing at the null device so no unparsed ProxyCommand
 * or weak host-key setting can leak into the connection.
 */
export function buildSshInvocation(
  target: RemoteTarget,
  command: string,
  options: BuildSshInvocationOptions = {},
): SshInvocation {
  const platform = options.platform ?? process.platform;
  const nullConfig = options.nullConfigFile ?? (platform === "win32" ? "NUL" : "/dev/null");
  const host = target.host.trim();
  const hostKeyChecking = target.hostKeyChecking ?? "yes";
  const connectTimeout = options.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_SECONDS;
  const args: string[] = [
    "-F",
    nullConfig,
    "-o",
    "BatchMode=yes",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "PreferredAuthentications=publickey",
    "-o",
    `StrictHostKeyChecking=${hostKeyChecking}`,
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
  ];
  if (target.knownHostsFile !== undefined) {
    args.push("-o", `UserKnownHostsFile=${expandHome(target.knownHostsFile)}`);
  }
  if (target.identityFile !== undefined) {
    args.push("-o", "IdentitiesOnly=yes", "-i", expandHome(target.identityFile));
  }
  if (target.port !== undefined) {
    args.push("-p", String(target.port));
  }
  if (target.proxyJump !== undefined) {
    args.push("-J", target.proxyJump.trim());
  }
  const destination = target.user ? `${target.user}@${host}` : host;
  args.push(destination, command);
  return { file: options.sshBinary ?? "ssh", args };
}

export interface SshTransportOptions {
  sshBinary?: string;
  defaultTimeoutMs?: number;
  defaultMaxOutputChars?: number;
  policy?: RemoteCommandPolicy;
  connectTimeoutSeconds?: number;
  platform?: NodeJS.Platform;
  nullConfigFile?: string;
  spawnImpl?: typeof spawn;
}

/** SSH transport implementation with strict options, bounded output and timeout. */
export class SshTransport implements HostTransport {
  readonly name = "ssh";
  private readonly options: SshTransportOptions;

  constructor(options: SshTransportOptions = {}) {
    this.options = options;
  }

  private fail(reason: string, startedAt: number, errorClass: string, error?: string): RemoteCommandResult {
    return {
      status: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      truncated: false,
      durationMs: Date.now() - startedAt,
      errorClass,
      error: error ?? reason,
    };
  }

  run(request: RemoteCommandRequest): Promise<RemoteCommandResult> {
    const startedAt = Date.now();
    const targetProblem = validateRemoteTarget(request.target);
    if (targetProblem) {
      return Promise.resolve(this.fail(targetProblem, startedAt, "invalid_target", targetProblem));
    }
    const policyResult = checkRemoteCommand(request.command, this.options.policy);
    if (!policyResult.allowed) {
      return Promise.resolve(
        this.fail(policyResult.reason, startedAt, "policy_denied", policyResult.reason),
      );
    }
    if (request.signal?.aborted) {
      return Promise.resolve(this.fail("aborted", startedAt, "aborted", "aborted"));
    }

    const invocation = buildSshInvocation(request.target, request.command, {
      sshBinary: this.options.sshBinary ?? process.env.DIRGHA_SSH_BINARY ?? "ssh",
      platform: this.options.platform,
      nullConfigFile: this.options.nullConfigFile,
      connectTimeoutSeconds: this.options.connectTimeoutSeconds,
    });
    const timeoutMs = request.timeoutMs ?? this.options.defaultTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
    const maxOutputChars =
      request.maxOutputChars ?? this.options.defaultMaxOutputChars ?? DEFAULT_REMOTE_MAX_OUTPUT_CHARS;
    const spawnImpl = this.options.spawnImpl ?? spawn;

    return new Promise<RemoteCommandResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let stdoutChars = 0;
      let stderrChars = 0;
      let truncated = false;
      let timedOut = false;
      let timeoutTimer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (request.signal) request.signal.removeEventListener("abort", onAbort);
      };

      const killChild = (child: ReturnType<typeof spawn>) => {
        try {
          child.kill("SIGTERM");
        } catch {
          // The child may already have exited.
        }
        if (killTimer === null) {
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              child.kill("SIGKILL");
            } catch {
              // The child may already have exited.
            }
          }, 1000);
          killTimer.unref?.();
        }
      };

      const finish = (result: RemoteCommandResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawnImpl(invocation.file, invocation.args, {
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
          env: process.env,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        finish(this.fail("spawn_error", startedAt, "spawn_error", message));
        return;
      }

      function onAbort() {
        killChild(child);
        finish({
          status: null,
          stdout: stdout.slice(0, maxOutputChars),
          stderr: stderr.slice(0, maxOutputChars),
          timedOut: false,
          truncated,
          durationMs: Date.now() - startedAt,
          errorClass: "aborted",
          error: "aborted",
        });
      }

      if (request.signal) request.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (error) => {
        const errno = error as NodeJS.ErrnoException;
        if (errno.code === "ENOENT") {
          finish(
            this.fail(
              "ssh_unavailable",
              startedAt,
              "ssh_unavailable",
              `OpenSSH client '${invocation.file}' was not found; remote execution is unavailable on this host`,
            ),
          );
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        finish(this.fail("spawn_error", startedAt, "spawn_error", message));
      });

      child.on("close", (code) => {
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (timedOut) {
          finish({
            status: null,
            stdout: stdout.slice(0, maxOutputChars),
            stderr: stderr.slice(0, maxOutputChars),
            timedOut: true,
            truncated,
            durationMs: Date.now() - startedAt,
            errorClass: "timeout",
            error: "timeout",
          });
          return;
        }
        finish({
          status: code,
          stdout: stdout.slice(0, maxOutputChars),
          stderr: stderr.slice(0, maxOutputChars),
          timedOut: false,
          truncated,
          durationMs: Date.now() - startedAt,
        });
      });

      const collect = (chunk: string, which: "stdout" | "stderr") => {
        if (which === "stdout") {
          stdoutChars += chunk.length;
          if (stdoutChars > maxOutputChars) truncated = true;
          if (stdout.length < maxOutputChars) {
            stdout += chunk.slice(0, maxOutputChars - stdout.length);
          }
        } else {
          stderrChars += chunk.length;
          if (stderrChars > maxOutputChars) truncated = true;
          if (stderr.length < maxOutputChars) {
            stderr += chunk.slice(0, maxOutputChars - stderr.length);
          }
        }
      };

      if (child.stdout) {
        (child.stdout as Readable).setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
      }
      if (child.stderr) {
        (child.stderr as Readable).setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
      }
      if (child.stdin) {
        const stdin = child.stdin as Writable;
        stdin.on("error", () => {
          // Ignore EPIPE when the child exits before reading stdin.
        });
        stdin.end(request.stdin ?? "");
      }

      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled) return;
        timedOut = true;
        killChild(child);
        finish({
          status: null,
          stdout: stdout.slice(0, maxOutputChars),
          stderr: stderr.slice(0, maxOutputChars),
          timedOut: true,
          truncated,
          durationMs: Date.now() - startedAt,
          errorClass: "timeout",
          error: "timeout",
        });
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  }
}

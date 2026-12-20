/**
 * Runner-local sandbox adapter (DI6).
 *
 * The control-plane runner is a standalone package (no runtime import of the
 * CLI's src/safety/sandbox tree), so this module mirrors the v2 bwrap tier:
 * read-only host FS, writable workspace only, network denied by default via
 * --unshare-net, seccomp-BPF syscall filter, and cgroup v2 pids/memory caps
 * where the host exposes a writable hierarchy. When bubblewrap or namespaces
 * are unavailable the adapter reports an honest unavailable reason and the
 * CommandExecutor fails closed for auto/strict policies — it never silently
 * falls back to a host spawn.
 *
 * Policy: explicit option > DIRGHA_SANDBOX_MODE/DIRGHA_SANDBOX_NETWORK >
 * default "off" (developer profile, unchanged direct spawn). Strict always
 * denies network; auto denies network unless explicitly opted in.
 *
 * Filesystem containment starts from an empty tmpfs root with only a minimal
 * read-only runtime (`/usr`, `/bin`, `/lib`, `/lib64`, `/etc/ld.so.cache`,
 * `/etc/alternatives`) plus private `/tmp`, `/proc` and `/dev`; host paths
 * such as `/etc/passwd`, `/root`, `/sys` and host `/tmp` are absent.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type RunnerSandboxMode = "off" | "auto" | "strict";

export interface RunnerSandboxPolicy {
  mode: RunnerSandboxMode;
  networkAllowed: boolean;
}

export const DEFAULT_RUNNER_SANDBOX_POLICY: RunnerSandboxPolicy = {
  mode: "off",
  networkAllowed: false,
};

export function isRunnerSandboxMode(value: unknown): value is RunnerSandboxMode {
  return value === "off" || value === "auto" || value === "strict";
}

export function parseRunnerSandboxNetwork(
  value: string | boolean | undefined,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  switch (value.trim().toLowerCase()) {
    case "allow":
    case "allowed":
    case "true":
    case "1":
    case "yes":
      return true;
    case "deny":
    case "denied":
    case "false":
    case "0":
    case "no":
      return false;
    default:
      return undefined;
  }
}

export function resolveRunnerSandboxPolicy(
  input: {
    mode?: string | RunnerSandboxMode;
    networkAllowed?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): RunnerSandboxPolicy {
  const env = input.env ?? process.env;
  const rawMode = input.mode ?? env.DIRGHA_SANDBOX_MODE;
  const mode: RunnerSandboxMode = isRunnerSandboxMode(rawMode) ? rawMode : "off";
  if (mode !== "auto") return { mode, networkAllowed: false };
  const networkAllowed =
    input.networkAllowed ??
    parseRunnerSandboxNetwork(env.DIRGHA_SANDBOX_NETWORK) ??
    false;
  return { mode, networkAllowed };
}

export interface RunnerSandboxExecOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  writablePaths?: string[];
  networkAllowed: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  stdin?: string;
}

export interface RunnerSandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  platform: string;
}

export interface RunnerSandboxAvailability {
  available: boolean;
  reason: string;
}

export interface RunnerSandboxAdapter {
  readonly name: string;
  availability(): Promise<RunnerSandboxAvailability>;
  exec(opts: RunnerSandboxExecOptions): Promise<RunnerSandboxExecResult>;
}

export const RUNNER_SANDBOX_NAMES = [
  "noop",
  "seatbelt",
  "landlock",
  "bwrap",
  "windows",
] as const;

export class UnavailableRunnerSandbox implements RunnerSandboxAdapter {
  readonly name: string;
  private readonly why: string;

  constructor(name: string, reason: string) {
    this.name = name;
    this.why = reason;
  }

  async availability(): Promise<RunnerSandboxAvailability> {
    return { available: false, reason: this.why };
  }

  async exec(_opts: RunnerSandboxExecOptions): Promise<RunnerSandboxExecResult> {
    throw new Error(
      `Sandbox adapter "${this.name}" cannot contain this command: ${this.why}. Refusing to run it uncontained.`,
    );
  }
}

const BWRAP_BINARY = "/usr/bin/bwrap";

export interface BwrapRunnerSandboxOptions {
  seccomp?: boolean;
  pidsMax?: number;
  memoryMaxMb?: number;
  cgroupRoot?: string;
  probe?: () => { ok: boolean; reason?: string };
}

export function probeBwrapNamespaces(): { ok: boolean; reason?: string } {
  try {
    const res = spawnSync(
      BWRAP_BINARY,
      [
        "--die-with-parent",
        "--unshare-net",
        "--unshare-pid",
        "--ro-bind", "/", "/",
        "--proc", "/proc",
        "--dev", "/dev",
        "--",
        "/bin/true",
      ],
      { timeout: 3000, encoding: "utf8" },
    );
    if (res.error) {
      return { ok: false, reason: `bwrap namespace probe failed to spawn: ${res.error.message}` };
    }
    if (res.status !== 0) {
      const detail = (res.stderr ?? "").trim().slice(0, 300);
      return {
        ok: false,
        reason: `bwrap namespace probe exited ${String(res.status)}${detail ? `: ${detail}` : ""}`,
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `bwrap namespace probe threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ── seccomp-BPF (mirrors src/safety/sandbox/seccomp.ts) ────────────────────

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EPERM = 1;
const ENOSYS = 38;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;

interface SyscallRule {
  nr: number;
  errno?: number;
}

const BLOCKED_X86_64: readonly SyscallRule[] = [
  { nr: 101 }, { nr: 103 }, { nr: 135 }, { nr: 153 }, { nr: 154 },
  { nr: 155 }, { nr: 159 }, { nr: 161 }, { nr: 163 }, { nr: 164 },
  { nr: 165 }, { nr: 166 }, { nr: 167 }, { nr: 168 }, { nr: 169 },
  { nr: 172 }, { nr: 173 }, { nr: 175 }, { nr: 176 }, { nr: 179 },
  { nr: 212 }, { nr: 227 }, { nr: 246 }, { nr: 248 }, { nr: 249 },
  { nr: 250 }, { nr: 272 }, { nr: 298 }, { nr: 300 }, { nr: 303 },
  { nr: 304 }, { nr: 305 }, { nr: 308 }, { nr: 310 }, { nr: 311 },
  { nr: 313 }, { nr: 320 }, { nr: 321 }, { nr: 323 }, { nr: 428 },
  { nr: 429 }, { nr: 430 }, { nr: 431 }, { nr: 432 }, { nr: 433 },
  { nr: 435, errno: ENOSYS }, { nr: 442 },
];

const BLOCKED_AARCH64: readonly SyscallRule[] = [
  { nr: 18 }, { nr: 39 }, { nr: 40 }, { nr: 41 }, { nr: 51 },
  { nr: 58 }, { nr: 60 }, { nr: 89 }, { nr: 92 }, { nr: 97 },
  { nr: 104 }, { nr: 105 }, { nr: 106 }, { nr: 112 }, { nr: 116 },
  { nr: 117 }, { nr: 142 }, { nr: 170 }, { nr: 171 }, { nr: 217 },
  { nr: 218 }, { nr: 219 }, { nr: 224 }, { nr: 225 }, { nr: 241 },
  { nr: 262 }, { nr: 264 }, { nr: 265 }, { nr: 266 }, { nr: 268 },
  { nr: 270 }, { nr: 271 }, { nr: 273 }, { nr: 280 }, { nr: 282 },
  { nr: 294 }, { nr: 428 }, { nr: 429 }, { nr: 430 }, { nr: 431 },
  { nr: 432 }, { nr: 433 }, { nr: 435, errno: ENOSYS }, { nr: 449 },
];

function bpfInsn(code: number, jt: number, jf: number, k: number): Buffer {
  const buf = Buffer.alloc(8);
  buf.writeUInt16LE(code, 0);
  buf.writeUInt8(jt, 2);
  buf.writeUInt8(jf, 3);
  buf.writeUInt32LE(k >>> 0, 4);
  return buf;
}

function buildSeccompFilter(arch: string = process.arch): Buffer | null {
  let auditArch: number;
  let rules: readonly SyscallRule[];
  if (arch === "x64" || arch === "x86_64") {
    auditArch = AUDIT_ARCH_X86_64;
    rules = BLOCKED_X86_64;
  } else if (arch === "arm64" || arch === "aarch64") {
    auditArch = AUDIT_ARCH_AARCH64;
    rules = BLOCKED_AARCH64;
  } else {
    return null;
  }
  const parts: Buffer[] = [
    bpfInsn(BPF_LD_W_ABS, 0, 0, 4),
    bpfInsn(BPF_JMP_JEQ_K, 1, 0, auditArch),
    bpfInsn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    bpfInsn(BPF_LD_W_ABS, 0, 0, 0),
  ];
  for (const rule of rules) {
    parts.push(bpfInsn(BPF_JMP_JEQ_K, 0, 1, rule.nr));
    parts.push(bpfInsn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO | (rule.errno ?? EPERM)));
  }
  parts.push(bpfInsn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW));
  return Buffer.concat(parts);
}

// ── cgroup v2 caps (mirrors src/safety/sandbox/cgroup.ts) ──────────────────

interface CgroupLease {
  dir: string;
  attach(pid: number | undefined): void;
  destroy(): void;
}

let cgroupLeaseCounter = 0;

function createCgroupLease(
  limits: { pidsMax?: number; memoryMaxMb?: number },
  rootOverride?: string,
): CgroupLease | null {
  if (limits.pidsMax === undefined && limits.memoryMaxMb === undefined) return null;
  const root = rootOverride ?? process.env.DIRGHA_SANDBOX_CGROUP_ROOT ?? "/sys/fs/cgroup";
  try {
    if (!existsSync(join(root, "cgroup.controllers"))) return null;
    const parent = join(root, "dirgha-sandbox");
    mkdirSync(parent, { recursive: true });
    const wanted: string[] = [];
    if (limits.pidsMax !== undefined) wanted.push("+pids");
    if (limits.memoryMaxMb !== undefined) wanted.push("+memory");
    try {
      writeFileSync(join(parent, "cgroup.subtree_control"), wanted.join(" "));
    } catch {
      /* parent may already have controllers enabled */
    }
    cgroupLeaseCounter += 1;
    const dir = join(
      parent,
      `run-${process.pid}-${Date.now().toString(36)}-${cgroupLeaseCounter}`,
    );
    mkdirSync(dir);
    if (limits.pidsMax !== undefined) {
      writeFileSync(join(dir, "pids.max"), String(Math.max(1, Math.floor(limits.pidsMax))));
    }
    if (limits.memoryMaxMb !== undefined) {
      writeFileSync(
        join(dir, "memory.max"),
        String(Math.max(1, Math.floor(limits.memoryMaxMb)) * 1024 * 1024),
      );
      try {
        writeFileSync(join(dir, "memory.swap.max"), "0");
      } catch {
        /* swap controller may be unavailable; memory.max still applies */
      }
    }
    let destroyed = false;
    return {
      dir,
      attach(pid: number | undefined): void {
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
        try {
          writeFileSync(join(dir, "cgroup.procs"), String(pid));
        } catch {
          /* best effort */
        }
      },
      destroy(): void {
        if (destroyed) return;
        destroyed = true;
        try {
          rmdirSync(dir);
        } catch {
          const retry = setTimeout(() => {
            try {
              rmdirSync(dir);
            } catch {
              /* tasks may still be exiting */
            }
          }, 150);
          retry.unref?.();
        }
      },
    };
  } catch {
    return null;
  }
}

export class BwrapRunnerSandbox implements RunnerSandboxAdapter {
  readonly name = "bwrap";
  private readonly seccompEnabled: boolean;
  private readonly pidsMax?: number;
  private readonly memoryMaxMb?: number;
  private readonly cgroupRoot?: string;
  private readonly probe?: () => { ok: boolean; reason?: string };

  constructor(options: BwrapRunnerSandboxOptions = {}) {
    this.seccompEnabled = options.seccomp !== false;
    this.pidsMax = options.pidsMax ?? 64;
    this.memoryMaxMb = options.memoryMaxMb ?? 512;
    this.cgroupRoot = options.cgroupRoot;
    this.probe = options.probe;
  }

  async availability(): Promise<RunnerSandboxAvailability> {
    try {
      accessSync(BWRAP_BINARY, constants.X_OK);
    } catch {
      return {
        available: false,
        reason: `bubblewrap binary not found or not executable at ${BWRAP_BINARY}`,
      };
    }
    const probe = (this.probe ?? probeBwrapNamespaces)();
    if (!probe.ok) {
      return {
        available: false,
        reason: probe.reason ?? "bubblewrap namespace probe failed (namespaces may be disabled)",
      };
    }
    return {
      available: true,
      reason: "bubblewrap namespaces available (read-only host FS, unshared net, seccomp, cgroup caps)",
    };
  }

  async exec(opts: RunnerSandboxExecOptions): Promise<RunnerSandboxExecResult> {
    if (opts.signal?.aborted) {
      return {
        stdout: "",
        stderr: "",
        exitCode: -1,
        timedOut: false,
        aborted: true,
        platform: "linux-bwrap",
      };
    }
    for (const path of opts.writablePaths ?? []) {
      if (resolve(path) === "/") {
        throw new Error("BwrapRunnerSandbox refuses to bind the host root (/) writable");
      }
    }
    const writable = opts.writablePaths ?? [];
    const cwdWritable = writable.includes(opts.cwd);

    let seccompFd: number | undefined;
    let seccompDir: string | undefined;
    let lease: CgroupLease | null = null;
    try {
      if (this.seccompEnabled) {
        const filter = buildSeccompFilter();
        if (filter) {
          seccompDir = mkdtempSync(join(tmpdir(), "dirgha-runner-seccomp-"));
          const path = join(seccompDir, "filter.bpf");
          writeFileSync(path, filter);
          seccompFd = openSync(path, "r");
        }
      }
      lease = createCgroupLease(
        { pidsMax: this.pidsMax, memoryMaxMb: this.memoryMaxMb },
        this.cgroupRoot,
      );

      const extraFds: Array<{ childFd: number; parentFd: number }> = [];
      let nextFd = 3;
      let seccompChildFd: number | undefined;
      if (seccompFd !== undefined) {
        seccompChildFd = nextFd;
        extraFds.push({ childFd: seccompChildFd, parentFd: seccompFd });
        seccompFd = undefined;
        nextFd += 1;
      }
      const gateFd = lease ? nextFd : undefined;

      const args = [
        "--die-with-parent",
        "--new-session",
        "--cap-drop", "ALL",
        "--tmpfs", "/",
        "--ro-bind", "/usr", "/usr",
        "--ro-bind-try", "/bin", "/bin",
        "--ro-bind-try", "/lib", "/lib",
        "--ro-bind-try", "/lib64", "/lib64",
        "--dir", "/etc",
        "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
        "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
      ];
      if (opts.networkAllowed) {
        args.push(
          "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
          "--ro-bind-try", "/etc/hosts", "/etc/hosts",
          "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
          "--ro-bind-try", "/etc/ssl/certs", "/etc/ssl/certs",
        );
      }
      args.push(
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
        cwdWritable ? "--bind" : "--ro-bind", opts.cwd, opts.cwd,
        "--chdir", opts.cwd,
      );
      for (const path of writable) {
        if (path === opts.cwd) continue;
        args.push("--bind", path, path);
      }
      // Freeze the root mount read-only after creating bind destinations so
      // the ephemeral root directories cannot be written either.
      args.push("--remount-ro", "/");
      if (!opts.networkAllowed) args.push("--unshare-net");
      args.push("--unshare-ipc", "--unshare-pid", "--unshare-uts", "--unshare-cgroup-try");
      if (seccompChildFd !== undefined) args.push("--seccomp", String(seccompChildFd));
      if (gateFd !== undefined) args.push("--block-fd", String(gateFd));
      args.push("--", ...opts.command);

      return await this.spawnBwrap(opts, args, extraFds, gateFd, lease);
    } finally {
      if (seccompFd !== undefined) {
        try {
          closeSync(seccompFd);
        } catch {
          /* ignore */
        }
      }
      lease?.destroy();
      if (seccompDir) {
        try {
          rmSync(seccompDir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  private spawnBwrap(
    opts: RunnerSandboxExecOptions,
    args: string[],
    extraFds: Array<{ childFd: number; parentFd: number }>,
    gateFd: number | undefined,
    lease: CgroupLease | null,
  ): Promise<RunnerSandboxExecResult> {
    return new Promise<RunnerSandboxExecResult>((resolvePromise) => {
      const stdio: unknown[] = ["pipe", "pipe", "pipe"];
      const setStdio = (idx: number, value: unknown): void => {
        while (stdio.length <= idx) stdio.push("ignore");
        stdio[idx] = value;
      };
      for (const extra of extraFds) setStdio(extra.childFd, extra.parentFd);
      if (gateFd !== undefined) setStdio(gateFd, "pipe");

      let child: ReturnType<typeof spawn>;
      try {
        let file: string = BWRAP_BINARY;
        let spawnArgs = args;
        if (lease) {
          // bubblewrap forks its inner process before honoring --block-fd, so
          // attaching the directly-spawned pid races with that fork. Move a
          // shell trampoline into the capped cgroup synchronously, then exec
          // bwrap so every descendant inherits the pids/memory caps.
          const procsPath = join(lease.dir, "cgroup.procs");
          spawnArgs = [
            "-c",
            'echo "$$" > "$1" || exit 125; shift; exec "$@"',
            "dirgha-runner-cgroup",
            procsPath,
            BWRAP_BINARY,
            ...args,
          ];
          file = "/bin/sh";
        }
        child = spawn(file, spawnArgs, {
          cwd: opts.cwd,
          env: opts.env,
          stdio: stdio as never,
        });
      } catch (err) {
        for (const extra of extraFds) {
          try {
            closeSync(extra.parentFd);
          } catch {
            /* ignore */
          }
        }
        resolvePromise({
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: -1,
          timedOut: false,
          aborted: false,
          platform: "linux-bwrap",
        });
        return;
      }
      for (const extra of extraFds) {
        try {
          closeSync(extra.parentFd);
        } catch {
          /* ignore */
        }
      }

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      let timeoutTimer: NodeJS.Timeout | null = null;

      const finish = (result: RunnerSandboxExecResult): void => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        resolvePromise(result);
      };

      try {
        // Cgroup membership is established by the shell trampoline above
        // before bwrap starts; no post-spawn attach race remains.
      } finally {
        if (gateFd !== undefined) {
          const gate = (child as unknown as {
            stdio?: Array<{ write?: (s: string) => void; end?: () => void } | null>;
          }).stdio?.[gateFd];
          try {
            gate?.write?.("1");
            gate?.end?.();
          } catch {
            /* ignore */
          }
        }
      }

      const killChild = (): void => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
        if (killTimer === null) {
          killTimer = setTimeout(() => {
            killTimer = null;
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
          }, 1000);
          killTimer.unref?.();
        }
      };

      const onAbort = (): void => {
        aborted = true;
        killChild();
        finish({
          stdout,
          stderr,
          exitCode: -1,
          timedOut: false,
          aborted: true,
          platform: "linux-bwrap",
        });
      };
      if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err) => {
        finish({
          stdout,
          stderr: err instanceof Error ? err.message : String(err),
          exitCode: -1,
          timedOut: false,
          aborted: false,
          platform: "linux-bwrap",
        });
      });
      child.on("close", (code) => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        finish({
          stdout,
          stderr,
          exitCode: code ?? -1,
          timedOut,
          aborted,
          platform: "linux-bwrap",
        });
      });
      if (child.stdout) {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
      }
      if (child.stdin) {
        child.stdin.on("error", () => {
          /* ignore EPIPE */
        });
        child.stdin.end(opts.stdin ?? undefined);
      }
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killChild();
        finish({
          stdout,
          stderr,
          exitCode: -1,
          timedOut: true,
          aborted: false,
          platform: "linux-bwrap",
        });
      }, opts.timeoutMs);
      timeoutTimer.unref?.();
    });
  }
}

export async function selectRunnerSandbox(override?: string): Promise<RunnerSandboxAdapter> {
  const choice = (override ?? process.env.DIRGHA_SANDBOX ?? "").trim();
  if (choice) {
    switch (choice) {
      case "bwrap":
        return new BwrapRunnerSandbox();
      case "noop":
        return new UnavailableRunnerSandbox(
          "noop",
          "noop provides no containment and is never accepted for auto/strict runner policies",
        );
      case "seatbelt":
        return new UnavailableRunnerSandbox(
          "seatbelt",
          "runner sandbox adapter for macOS Seatbelt is not implemented in this build",
        );
      case "landlock":
        return new UnavailableRunnerSandbox(
          "landlock",
          "native Landlock helper is not shipped; use bwrap on Linux",
        );
      case "windows":
        return new UnavailableRunnerSandbox(
          "windows",
          "Windows JobObject/integrity helper is not shipped",
        );
      default:
        throw new Error(
          `Unknown sandbox "${choice}". Valid values: ${RUNNER_SANDBOX_NAMES.join(", ")} (or leave unset for auto-detection).`,
        );
    }
  }
  if (process.platform === "linux") return new BwrapRunnerSandbox();
  if (process.platform === "darwin") {
    return new UnavailableRunnerSandbox(
      "seatbelt",
      "runner sandbox adapter for macOS Seatbelt is not implemented in this build",
    );
  }
  if (process.platform === "win32") {
    return new UnavailableRunnerSandbox(
      "windows",
      "Windows JobObject/integrity helper is not shipped",
    );
  }
  return new UnavailableRunnerSandbox(
    "none",
    `no runner sandbox adapter for platform ${process.platform}`,
  );
}

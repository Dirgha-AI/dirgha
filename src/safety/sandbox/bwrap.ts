/**
 * Linux bubblewrap adapter (v2 hardened).
 *
 * Containment model:
 *   - an empty tmpfs root populated with only a minimal read-only runtime
 *     (`/usr`, `/bin`, `/lib`, `/lib64`, `/etc/ld.so.cache`,
 *     `/etc/alternatives`, plus resolv.conf/hosts/CA certs only when network
 *     is explicitly allowed, plus the directory of the resolved command
 *     executable when it lives outside those roots). Host paths such as
 *     `/etc/passwd`, `/root`, `/home`, `/sys`, `/var` and host `/tmp` are
 *     absent;
 *   - a private tmpfs on `/tmp`, fresh procfs in an unshared PID namespace,
 *     and a minimal devfs;
 *   - only `writablePaths` (the tool cwd in practice) are bind-mounted
 *     read-write; the cwd is mounted read-only unless named there;
 *   - capabilities are dropped (`--cap-drop ALL`);
 *   - network is denied by default via `--unshare-net` (plus ipc/pid/uts/
 *     cgroup namespaces);
 *   - a seccomp-BPF filter (see seccomp.ts) blocks mount/namespace/module/
 *     key/ptrace-style syscalls;
 *   - cgroup v2 pids.max/memory.max caps are applied where the host exposes
 *     a writable hierarchy (see cgroup.ts), with bwrap `--block-fd` holding
 *     the command until the parent moves bwrap into the capped cgroup.
 *
 * bubblewrap is process-level isolation sharing the host kernel; it is not a
 * VM boundary and must not be marketed as safe for hostile multi-tenant code.
 * Availability probes both the binary and a real namespace round-trip so a
 * host with bwrap installed but user namespaces disabled reports honest
 * unavailable instead of failing every command at run time.
 */

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  SandboxAdapter,
  SandboxCapabilities,
  SandboxDescriptor,
  SandboxExecOptions,
  SandboxResult,
} from './iface.js';
import { runDirect } from './noop.js';
import {
  DEFAULT_SANDBOX_RESOURCE_LIMITS,
  createCgroupLease,
  detectCgroupV2,
  type SandboxResourceLimits,
} from './cgroup.js';
import { buildSeccompFilter, seccompSupported } from './seccomp.js';
import {
  egressReportForTier,
  effectiveNetworkAllowed,
} from './egress.js';

export const BWRAP_BINARY = '/usr/bin/bwrap';

export interface BwrapSandboxOptions {
  /** Install the seccomp-BPF filter (default true). */
  seccomp?: boolean;
  /** cgroup v2 pids/memory caps; null disables cgroup caps entirely. */
  resourceLimits?: SandboxResourceLimits | null;
  /** Override cgroup v2 root (or set DIRGHA_SANDBOX_CGROUP_ROOT). */
  cgroupRoot?: string;
  /** Injectable namespace probe for tests. */
  probe?: () => { ok: boolean; reason?: string };
}

export interface BwrapProbeResult {
  ok: boolean;
  reason?: string;
}

/** Run a tiny sandboxed command to prove bwrap namespaces actually work. */
export function probeBwrapNamespaces(): BwrapProbeResult {
  try {
    const res = spawnSync(
      BWRAP_BINARY,
      [
        '--die-with-parent',
        '--unshare-net',
        '--unshare-pid',
        '--ro-bind', '/', '/',
        '--proc', '/proc',
        '--dev', '/dev',
        '--',
        '/bin/true',
      ],
      { timeout: 3000, encoding: 'utf8' },
    );
    if (res.error) {
      return { ok: false, reason: `bwrap namespace probe failed to spawn: ${res.error.message}` };
    }
    if (res.status !== 0) {
      const detail = (res.stderr ?? '').trim().slice(0, 300);
      return {
        ok: false,
        reason: `bwrap namespace probe exited ${String(res.status)}${detail ? `: ${detail}` : ''}`,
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

export class BwrapSandbox implements SandboxAdapter {
  readonly platform = 'linux-bwrap' as const;
  readonly tier = 'bwrap' as const;
  private readonly seccompEnabled: boolean;
  private readonly limits: SandboxResourceLimits;
  private readonly cgroupRootOverride?: string;
  private readonly probe?: () => BwrapProbeResult;

  constructor(options: BwrapSandboxOptions = {}) {
    this.seccompEnabled = options.seccomp !== false;
    this.limits =
      options.resourceLimits === null
        ? {}
        : { ...DEFAULT_SANDBOX_RESOURCE_LIMITS, ...(options.resourceLimits ?? {}) };
    this.cgroupRootOverride = options.cgroupRoot;
    this.probe = options.probe;
  }

  capabilities(): SandboxCapabilities {
    const cgroup = detectCgroupV2({ root: this.cgroupRootOverride });
    const cgroupCaps =
      cgroup.available &&
      (this.limits.pidsMax !== undefined || this.limits.memoryMaxMb !== undefined);
    return {
      fsIsolation: true,
      networkDeny: true,
      pidsCap: cgroupCaps && this.limits.pidsMax !== undefined,
      memoryCap: cgroupCaps && this.limits.memoryMaxMb !== undefined,
      seccomp: this.seccompEnabled && seccompSupported(),
      snapshot: false,
    };
  }

  async describe(): Promise<SandboxDescriptor> {
    const capabilities = this.capabilities();
    const egress = egressReportForTier('bwrap');
    let binaryOk = false;
    try {
      accessSync(BWRAP_BINARY, constants.X_OK);
      binaryOk = true;
    } catch {
      // fall through to honest unavailable
    }
    if (!binaryOk) {
      return {
        tier: 'bwrap',
        available: false,
        reason: `bubblewrap binary not found or not executable at ${BWRAP_BINARY}`,
        capabilities,
        egress,
      };
    }
    const probe = (this.probe ?? probeBwrapNamespaces)();
    if (!probe.ok) {
      return {
        tier: 'bwrap',
        available: false,
        reason: probe.reason ?? 'bubblewrap namespace probe failed (namespaces may be disabled)',
        capabilities,
        egress,
      };
    }
    const extras: string[] = [];
    if (capabilities.seccomp) extras.push('seccomp');
    if (capabilities.pidsCap || capabilities.memoryCap) extras.push('cgroup caps');
    return {
      tier: 'bwrap',
      available: true,
      reason: `bubblewrap namespaces available${extras.length > 0 ? ` (${extras.join(', ')})` : ''}`,
      capabilities,
      egress,
    };
  }

  async available(): Promise<boolean> {
    return (await this.describe()).available;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    const writable = opts.writablePaths ?? [];
    for (const path of writable) {
      if (resolve(path) === '/') {
        throw new Error('BwrapSandbox refuses to bind the host root (/) writable');
      }
    }
    let seccompFd: number | undefined;
    let seccompDir: string | undefined;
    let lease: ReturnType<typeof createCgroupLease> = null;

    try {
      if (this.seccompEnabled) {
        const filter = buildSeccompFilter();
        if (filter) {
          seccompDir = mkdtempSync(join(tmpdir(), 'dirgha-seccomp-'));
          const seccompPath = join(seccompDir, 'filter.bpf');
          writeFileSync(seccompPath, filter);
          seccompFd = openSync(seccompPath, 'r');
        }
      }

      lease = createCgroupLease(this.limits, { root: this.cgroupRootOverride });

      const extraFds: Array<{ childFd: number; parentFd: number }> = [];
      let nextChildFd = 3;
      let seccompChildFd: number | undefined;
      if (seccompFd !== undefined) {
        seccompChildFd = nextChildFd;
        extraFds.push({ childFd: seccompChildFd, parentFd: seccompFd });
        seccompFd = undefined; // ownership transferred to runDirect
        nextChildFd += 1;
      }
      const gateFd = lease ? nextChildFd : undefined;

      const args = buildBwrapArgs(opts, {
        seccompFd: seccompChildFd,
        gateFd,
      });

      let command = [BWRAP_BINARY, ...args, '--', ...opts.command];
      if (lease) {
        // bubblewrap forks its inner process before honoring --block-fd, so
        // attaching the directly-spawned pid races with that fork and the
        // payload can escape the cgroup. A tiny shell trampoline moves itself
        // into the capped cgroup synchronously and then execs bwrap, so every
        // descendant inherits the pids/memory caps.
        const procsPath = join(lease.dir, 'cgroup.procs');
        command = [
          '/bin/sh',
          '-c',
          'echo "$$" > "$1" || exit 125; shift; exec "$@"',
          'dirgha-sandbox-cgroup',
          procsPath,
          ...command,
        ];
      }

      const result = await runDirect(
        {
          ...opts,
          command,
          extraFds,
          gateFd,
        },
        'linux-bwrap',
      );
      return result;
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
}

export interface BwrapArgHardening {
  seccompFd?: number;
  gateFd?: number;
}

/** Runtime roots the base sandbox already mounts read-only. */
const BASE_RUNTIME_ROOTS = ['/usr', '/bin', '/lib', '/lib64'] as const;

function underBaseRuntime(path: string): boolean {
  return BASE_RUNTIME_ROOTS.some((root) => path === root || path.startsWith(`${root}/`));
}

/**
 * Resolve the executable a command will actually exec: a path is taken as
 * given (relative to the sandbox cwd), a bare name is looked up through the
 * same PATH the sandboxed process receives.
 */
function resolveCommandExecutable(
  command: readonly string[],
  cwd: string,
  env: Record<string, string> | undefined,
): string | undefined {
  const exe = command[0];
  if (!exe) return undefined;
  if (exe.includes('/')) {
    const candidate = exe.startsWith('/') ? exe : resolve(cwd, exe);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      return undefined;
    }
  }
  const searchPath = env?.PATH ?? process.env.PATH ?? '';
  for (const dir of searchPath.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, exe);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here; keep searching
    }
  }
  return undefined;
}

/**
 * Read-only runtime paths the sandbox must expose for payloads to exec.
 *
 * The base mounts cover /usr, /bin, /lib and /lib64. A runtime installed
 * anywhere else (nvm, a toolcache under /opt, ~/.local) is invisible inside
 * the sandbox, so even a command the caller legitimately asked for dies with
 * bwrap's exec failure. Two runtimes are kept visible: the one executing the
 * sandbox itself (`process.execPath` - child tooling such as npm scripts
 * resolves it first) and the one the requested command resolves to. Only the
 * executable's own directory is exposed, read-only, and the host root is
 * never bound (a root-level executable is bound as a file).
 */
export function runtimeReadOnlyBinds(opts: SandboxExecOptions): string[] {
  const executables = new Set<string>();
  if (process.execPath.startsWith('/')) executables.add(process.execPath);
  const commandExecutable = resolveCommandExecutable(opts.command, opts.cwd, opts.env);
  if (commandExecutable) executables.add(commandExecutable);
  if (executables.size === 0) return [];
  const binds = new Set<string>();
  const add = (path: string) => {
    const dir = dirname(path);
    if (dir === '/') {
      // Never bind the host root read-only: that would expose all of it.
      binds.add(path);
      return;
    }
    if (underBaseRuntime(dir)) return;
    binds.add(dir);
  };
  for (const executable of executables) {
    add(executable);
    try {
      add(realpathSync(executable));
    } catch {
      // The path itself is enough when it cannot be resolved.
    }
  }
  const alreadyMounted = new Set<string>([
    opts.cwd,
    ...(opts.readOnlyPaths ?? []),
    ...(opts.writablePaths ?? []),
  ]);
  return [...binds].filter((path) => !alreadyMounted.has(path));
}

export function buildBwrapArgs(
  opts: SandboxExecOptions,
  hardening: BwrapArgHardening = {},
): string[] {
  // bwrap cannot filter egress destinations, so an allowlist request is
  // narrowed to the existing --unshare-net deny instead of being widened to
  // unrestricted network. Without a policy the flag is unchanged.
  const networkAllowed = effectiveNetworkAllowed(
    'bwrap',
    opts.networkAllowed,
    opts.egressPolicy,
  );
  const writable = opts.writablePaths ?? [];
  const readOnly = opts.readOnlyPaths ?? [];
  const cwdWritable = writable.includes(opts.cwd);
  const args = [
    '--die-with-parent',
    '--new-session',
    '--cap-drop', 'ALL',
    // Start from an empty root so host paths outside the runtime are absent
    // rather than merely read-only. /etc is not broadly bound: only the
    // dynamic-linker cache and alternatives symlinks are exposed.
    '--tmpfs', '/',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind-try', '/bin', '/bin',
    '--ro-bind-try', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--dir', '/etc',
    '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--ro-bind-try', '/etc/alternatives', '/etc/alternatives',
  ];
  if (networkAllowed) {
    // Only expose the name-service/CA files needed when network use was
    // explicitly opted in; the default deny path never sees them.
    args.push(
      '--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf',
      '--ro-bind-try', '/etc/hosts', '/etc/hosts',
      '--ro-bind-try', '/etc/nsswitch.conf', '/etc/nsswitch.conf',
      '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
    );
  }
  args.push(
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
  );
  // The runtime that will exec the payload may live outside /usr (toolcache,
  // nvm, ~/.local). Bind it read-only before the cwd/policy mounts so those
  // keep precedence, and never as writable.
  for (const runtimePath of runtimeReadOnlyBinds(opts)) {
    args.push('--ro-bind', runtimePath, runtimePath);
  }
  args.push(
    cwdWritable ? '--bind' : '--ro-bind', opts.cwd, opts.cwd,
    '--chdir', opts.cwd,
  );
  for (const path of readOnly) {
    if (path === opts.cwd) continue; // already mounted above; never double-mount
    args.push('--ro-bind', path, path);
  }
  for (const path of writable) {
    if (path === opts.cwd) continue; // already mounted writable above
    args.push('--bind', path, path);
  }
  // Freeze the root mount read-only after creating bind destinations so the
  // ephemeral root directories (e.g. /etc) cannot be written either.
  args.push('--remount-ro', '/');
  if (!networkAllowed) args.push('--unshare-net');
  args.push('--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try');
  if (hardening.seccompFd !== undefined) {
    args.push('--seccomp', String(hardening.seccompFd));
  }
  if (hardening.gateFd !== undefined) {
    args.push('--block-fd', String(hardening.gateFd));
  }
  return args;
}

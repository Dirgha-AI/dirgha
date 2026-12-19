/**
 * Linux bubblewrap adapter (v2 hardened).
 *
 * Containment model:
 *   - host filesystem mounted read-only (`--ro-bind / /`), a private tmpfs on
 *     /tmp, and a fresh procfs/devfs;
 *   - only `writablePaths` (the tool cwd in practice) are bind-mounted
 *     read-write; the cwd is mounted read-only unless named there;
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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
      isolation: 'process',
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
      };
    }
    const probe = (this.probe ?? probeBwrapNamespaces)();
    if (!probe.ok) {
      return {
        tier: 'bwrap',
        available: false,
        reason: probe.reason ?? 'bubblewrap namespace probe failed (namespaces may be disabled)',
        capabilities,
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
    const readOnly = opts.readOnlyPaths ?? [];
    const cwdWritable = writable.includes(opts.cwd);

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

      const result = await runDirect(
        {
          ...opts,
          command: [BWRAP_BINARY, ...args, '--', ...opts.command],
          extraFds,
          gateFd,
          onSpawned: (pid) => lease?.attach(pid),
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

export function buildBwrapArgs(
  opts: SandboxExecOptions,
  hardening: BwrapArgHardening = {},
): string[] {
  const writable = opts.writablePaths ?? [];
  const readOnly = opts.readOnlyPaths ?? [];
  const cwdWritable = writable.includes(opts.cwd);
  const args = [
    '--die-with-parent',
    '--new-session',
    '--ro-bind', '/', '/',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    cwdWritable ? '--bind' : '--ro-bind', opts.cwd, opts.cwd,
    '--chdir', opts.cwd,
  ];
  for (const path of readOnly) {
    if (path === opts.cwd) continue; // already mounted above; never double-mount
    args.push('--ro-bind', path, path);
  }
  for (const path of writable) {
    if (path === opts.cwd) continue; // already mounted writable above
    args.push('--bind', path, path);
  }
  if (!opts.networkAllowed) args.push('--unshare-net');
  args.push('--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup-try');
  if (hardening.seccompFd !== undefined) {
    args.push('--seccomp', String(hardening.seccompFd));
  }
  if (hardening.gateFd !== undefined) {
    args.push('--block-fd', String(hardening.gateFd));
  }
  return args;
}

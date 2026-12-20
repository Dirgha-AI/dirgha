/**
 * Best-effort cgroup v2 resource caps for the bwrap tier.
 *
 * bubblewrap itself has no cgroup flags, so we create a child cgroup under a
 * delegated parent, write `pids.max` / `memory.max`, and move the spawned
 * bwrap process into it (via `cgroup.procs`). When the host does not expose
 * a writable cgroup v2 hierarchy (unprivileged user, container without
 * delegation, non-Linux) we return null and the adapter reports
 * `pidsCap: false` / `memoryCap: false` honestly — the process still runs
 * with namespaces + seccomp + read-only host mounts, never silently claiming
 * resource caps it did not apply.
 *
 * `DIRGHA_SANDBOX_CGROUP_ROOT` can point at a delegated subtree. Defaults to
 * `/sys/fs/cgroup`.
 */

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export interface SandboxResourceLimits {
  /** Maximum tasks (threads count as tasks in cgroup v2). */
  pidsMax?: number;
  /** Maximum resident memory in MiB. */
  memoryMaxMb?: number;
}

export const DEFAULT_SANDBOX_RESOURCE_LIMITS: SandboxResourceLimits = {
  pidsMax: 64,
  memoryMaxMb: 512,
};

export interface CgroupProbe {
  available: boolean;
  reason: string;
  root: string;
}

export interface CgroupLease {
  dir: string;
  attach(pid: number | undefined): void;
  destroy(): void;
}

export function cgroupRoot(opts: { root?: string } = {}): string {
  return opts.root ?? process.env.DIRGHA_SANDBOX_CGROUP_ROOT ?? '/sys/fs/cgroup';
}

/**
 * Probe whether cgroup v2 looks writable. This is a cheap capability check;
 * createCgroupLease() still fails closed to null if the actual mkdir/write
 * is rejected.
 */
export function detectCgroupV2(opts: { root?: string } = {}): CgroupProbe {
  const root = cgroupRoot(opts);
  if (!existsSync(join(root, 'cgroup.controllers'))) {
    return {
      available: false,
      reason: `cgroup v2 hierarchy not found at ${root}`,
      root,
    };
  }
  try {
    accessSync(root, constants.W_OK);
  } catch {
    return {
      available: false,
      reason: `cgroup v2 hierarchy at ${root} is not writable`,
      root,
    };
  }
  return { available: true, reason: `cgroup v2 hierarchy writable at ${root}`, root };
}

let leaseCounter = 0;

/**
 * Create a per-exec cgroup with the requested caps. Returns null when the
 * hierarchy is not usable. The caller must call destroy() after the child
 * exits.
 */
export function createCgroupLease(
  limits: SandboxResourceLimits = DEFAULT_SANDBOX_RESOURCE_LIMITS,
  opts: { root?: string } = {},
): CgroupLease | null {
  const root = cgroupRoot(opts);
  const pidsMax = limits.pidsMax;
  const memoryMaxMb = limits.memoryMaxMb;
  if (pidsMax === undefined && memoryMaxMb === undefined) return null;
  try {
    if (!existsSync(join(root, 'cgroup.controllers'))) return null;
    const parent = join(root, 'dirgha-sandbox');
    mkdirSync(parent, { recursive: true });
    // Enable the controllers we need for children. On a delegated subtree
    // this succeeds; on a non-delegated parent it throws and we bail out.
    if (pidsMax !== undefined || memoryMaxMb !== undefined) {
      const wanted: string[] = [];
      if (pidsMax !== undefined) wanted.push('+pids');
      if (memoryMaxMb !== undefined) wanted.push('+memory');
      try {
        writeFileSync(join(parent, 'cgroup.subtree_control'), wanted.join(' '));
      } catch {
        // The parent may already have the controllers enabled; continue and
        // let the per-limit writes below decide whether caps are real.
      }
    }
    leaseCounter += 1;
    const dir = join(
      parent,
      `run-${process.pid}-${Date.now().toString(36)}-${leaseCounter}`,
    );
    mkdirSync(dir);
    if (pidsMax !== undefined) {
      writeFileSync(join(dir, 'pids.max'), String(Math.max(1, Math.floor(pidsMax))));
    }
    if (memoryMaxMb !== undefined) {
      writeFileSync(
        join(dir, 'memory.max'),
        String(Math.max(1, Math.floor(memoryMaxMb)) * 1024 * 1024),
      );
      // Do not let the workload escape the memory cap by swapping.
      try {
        writeFileSync(join(dir, 'memory.swap.max'), '0');
      } catch {
        /* swap controller may be unavailable; memory.max still applies */
      }
    }
    let destroyed = false;
    return {
      dir,
      attach(pid: number | undefined): void {
        if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return;
        try {
          writeFileSync(join(dir, 'cgroup.procs'), String(pid));
        } catch {
          // Attach is best-effort: if it races with exit, cleanup still runs.
        }
      },
      destroy(): void {
        if (destroyed) return;
        destroyed = true;
        try {
          rmdirSync(dir);
        } catch {
          // Regular-fs test roots keep pseudo-files; real cgroupfs may still
          // have exiting tasks. Retry briefly, then fall back to recursive
          // removal (which succeeds on regular-fs test roots).
          try {
            rmSync(dir, { recursive: true, force: true });
            return;
          } catch {
            /* pseudo-files in cgroupfs cannot be unlinked */
          }
          const retry = setTimeout(() => {
            try {
              rmdirSync(dir);
            } catch {
              /* tasks may still be exiting; cgroup is empty shortly after */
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

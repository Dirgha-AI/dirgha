/**
 * Sandbox adapter contract. The command-execution layer calls exec()
 * and receives stdout/stderr/exit-code. Adapters decide how to contain
 * the child process: macOS Seatbelt, Linux bwrap, Windows JobObject, or a
 * noop pass-through when no platform support exists.
 *
 * v2 adds an explicit capability matrix and honest availability reasons so
 * callers (CLI tools, the durable runner, operators) can see what a tier
 * actually guarantees before relying on it. Process-level tiers (bwrap,
 * seatbelt) share the host kernel and are NOT VM-grade isolation.
 */

export type SandboxPlatform =
  | 'macos'
  | 'linux'
  | 'linux-bwrap'
  | 'linux-microvm'
  | 'windows'
  | 'noop';

/** Containment tiers exposed by the v2 capability matrix. */
export type SandboxTier =
  | 'off'
  | 'bwrap'
  | 'seatbelt'
  | 'microvm'
  | 'landlock-stub'
  | 'windows-unavailable';

export const SANDBOX_TIERS: readonly SandboxTier[] = [
  'off',
  'bwrap',
  'seatbelt',
  'microvm',
  'landlock-stub',
  'windows-unavailable',
];

/** Honest strength of the isolation boundary a tier provides. */
export type SandboxIsolation = 'none' | 'process' | 'vm';

/** What a sandbox tier can enforce. False means "not provided", never "maybe". */
export interface SandboxCapabilities {
  /**
   * Boundary strength: 'vm' is VM-grade (dedicated guest kernel), 'process'
   * shares the host kernel (namespaces/LSM/profile), 'none' provides no
   * containment.
   */
  isolation: SandboxIsolation;
  /** Confines filesystem writes to declared paths (host FS read-only). */
  fsIsolation: boolean;
  /** Can deny network access (namespace/profile rule). */
  networkDeny: boolean;
  /** Can cap process/thread count (cgroup pids.max or equivalent). */
  pidsCap: boolean;
  /** Can cap memory (cgroup memory.max or equivalent). */
  memoryCap: boolean;
  /** Installs a syscall filter (seccomp-BPF). */
  seccomp: boolean;
  /** Can snapshot/restore filesystem or memory state. */
  snapshot: boolean;
}

/**
 * Declared capability ceiling per tier. Runtime `capabilities()` may report
 * fewer caps when a host facility (for example cgroup v2 delegation) is
 * unavailable; it must never report more than this matrix.
 */
export const SANDBOX_CAPABILITY_MATRIX: Record<SandboxTier, SandboxCapabilities> = {
  off: {
    isolation: 'none',
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  bwrap: {
    isolation: 'process',
    fsIsolation: true,
    networkDeny: true,
    pidsCap: true,
    memoryCap: true,
    seccomp: true,
    snapshot: false,
  },
  seatbelt: {
    isolation: 'process',
    fsIsolation: true,
    networkDeny: true,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  microvm: {
    isolation: 'vm',
    fsIsolation: true,
    networkDeny: true,
    pidsCap: true,
    memoryCap: true,
    seccomp: false,
    snapshot: true,
  },
  'landlock-stub': {
    isolation: 'none',
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  'windows-unavailable': {
    isolation: 'none',
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
};

export interface SandboxDescriptor {
  tier: SandboxTier;
  /** Honest runtime answer: false means exec() must not be relied on. */
  available: boolean;
  /** Human-readable reason for the availability answer. */
  reason: string;
  capabilities: SandboxCapabilities;
}

export interface SandboxExecOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  readOnlyPaths?: string[];
  writablePaths?: string[];
  networkAllowed: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SandboxResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  platform: SandboxPlatform;
}

/** Metadata returned when a workspace is snapshotted. */
export interface SandboxSnapshot {
  id: string;
  workspace: string;
  createdAt: string;
}

/** Result of restoring a snapshot: fresh workspace path plus preserved env. */
export interface SandboxRestoreResult {
  snapshotId: string;
  /** Instance/workspace identifier for the restored VM. */
  id: string;
  workspace: string;
  env: Record<string, string>;
  /** Measured boot/restore time in milliseconds. */
  bootMs: number;
}

/**
 * Snapshot/restore lifecycle contract. Adapters that advertise
 * capabilities.snapshot=true implement these in addition to SandboxAdapter.
 * snapshot(workspace) returns a snapshot id; destroy(id) releases either a
 * live instance or a stored snapshot; restore(id) produces a fresh workspace
 * with the snapshotted files and environment preserved.
 */
export interface SandboxSnapshotCapable {
  snapshot(
    workspace: string,
    opts?: { env?: Record<string, string> },
  ): Promise<SandboxSnapshot>;
  restore(id: string): Promise<SandboxRestoreResult>;
  destroy(id: string): Promise<void>;
}

export interface SandboxAdapter {
  readonly platform: SandboxPlatform;
  /** Optional explicit tier; derived from platform when omitted. */
  readonly tier?: SandboxTier;
  available(): Promise<boolean>;
  /** Capabilities this adapter instance can enforce on this host. */
  capabilities?(): SandboxCapabilities;
  /** Honest availability + reason + capabilities. */
  describe?(): Promise<SandboxDescriptor>;
  exec(opts: SandboxExecOptions): Promise<SandboxResult>;
}

export function isSandboxTier(value: unknown): value is SandboxTier {
  return typeof value === 'string' && (SANDBOX_TIERS as readonly string[]).includes(value);
}

export function isKnownSandboxPlatform(value: unknown): value is SandboxPlatform {
  return (
    value === 'macos' ||
    value === 'linux' ||
    value === 'linux-bwrap' ||
    value === 'linux-microvm' ||
    value === 'windows' ||
    value === 'noop'
  );
}

/**
 * Resolve an adapter's tier. An adapter carrying an unknown tier or an
 * unknown platform throws: callers must fail closed rather than guess.
 */
export function adapterTier(adapter: SandboxAdapter): SandboxTier {
  if (adapter.tier !== undefined) {
    if (!isSandboxTier(adapter.tier)) {
      throw new Error(`Unknown sandbox adapter tier: ${String(adapter.tier)}`);
    }
    return adapter.tier;
  }
  if (!isKnownSandboxPlatform(adapter.platform)) {
    throw new Error(`Unknown sandbox adapter platform: ${String(adapter.platform)}`);
  }
  switch (adapter.platform) {
    case 'linux-bwrap':
      return 'bwrap';
    case 'linux-microvm':
      return 'microvm';
    case 'macos':
      return 'seatbelt';
    case 'linux':
      return 'landlock-stub';
    case 'windows':
      return 'windows-unavailable';
    case 'noop':
      return 'off';
  }
}

export function capabilitiesForTier(tier: SandboxTier): SandboxCapabilities {
  if (!isSandboxTier(tier)) {
    throw new Error(`Unknown sandbox tier: ${String(tier)}`);
  }
  return { ...SANDBOX_CAPABILITY_MATRIX[tier] };
}

/** Capabilities for any adapter; unknown adapters throw (fail closed). */
export function adapterCapabilities(adapter: SandboxAdapter): SandboxCapabilities {
  const tier = adapterTier(adapter);
  if (typeof adapter.capabilities === 'function') {
    return { ...adapter.capabilities() };
  }
  return capabilitiesForTier(tier);
}

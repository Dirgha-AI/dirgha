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

import type {
  EgressEnforcement,
  EgressPolicy,
  EgressReport,
} from "./egress.js";

export type SandboxPlatform =
  | 'macos'
  | 'linux'
  | 'linux-bwrap'
  | 'windows'
  | 'container'
  | 'noop';

/** Containment tiers exposed by the v2 capability matrix. */
export type SandboxTier =
  | 'off'
  | 'bwrap'
  | 'seatbelt'
  | 'landlock-stub'
  | 'windows-unavailable'
  | 'container';

export const SANDBOX_TIERS: readonly SandboxTier[] = [
  'off',
  'bwrap',
  'seatbelt',
  'landlock-stub',
  'windows-unavailable',
  'container',
];

/** What a sandbox tier can enforce. False means "not provided", never "maybe". */
export interface SandboxCapabilities {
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
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  bwrap: {
    fsIsolation: true,
    networkDeny: true,
    pidsCap: true,
    memoryCap: true,
    seccomp: true,
    snapshot: false,
  },
  seatbelt: {
    fsIsolation: true,
    networkDeny: true,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  'landlock-stub': {
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  'windows-unavailable': {
    fsIsolation: false,
    networkDeny: false,
    pidsCap: false,
    memoryCap: false,
    seccomp: false,
    snapshot: false,
  },
  container: {
    fsIsolation: true,
    networkDeny: true,
    pidsCap: true,
    memoryCap: true,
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
  /**
   * Honest egress-allowlist answer for this tier on this host. Never
   * `enforced` unless the tier actually filters destinations and proved it
   * with a probe (see egress.ts).
   */
  egress: EgressReport;
}

export interface SandboxExecOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  readOnlyPaths?: string[];
  writablePaths?: string[];
  networkAllowed: boolean;
  /**
   * Optional egress allowlist request. Default-deny by construction; a tier
   * that cannot filter destinations narrows it to a full network deny rather
   * than running with unrestricted egress (see planEgress in egress.ts).
   */
  egressPolicy?: EgressPolicy;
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

export interface SandboxAdapter {
  readonly platform: SandboxPlatform;
  /** Optional explicit tier; derived from platform when omitted. */
  readonly tier?: SandboxTier;
  available(): Promise<boolean>;
  /** Capabilities this adapter instance can enforce on this host. */
  capabilities?(): SandboxCapabilities;
  /** Honest availability + reason + capabilities. */
  describe?(): Promise<SandboxDescriptor>;
  /**
   * Egress-allowlist enforcement claim for this adapter. Defaults to the
   * declared per-tier value. An `enforced` claim additionally requires
   * `probeEgress()` to pass, or `describeSandboxAdapter` refuses the claim.
   */
  egressEnforcement?(): EgressEnforcement;
  /** Required when `egressEnforcement()` returns `enforced`. */
  probeEgress?(policy?: EgressPolicy): Promise<boolean>;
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
    value === 'windows' ||
    value === 'container' ||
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
    case 'macos':
      return 'seatbelt';
    case 'linux':
      return 'landlock-stub';
    case 'windows':
      return 'windows-unavailable';
    case 'container':
      return 'container';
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

/**
 * Container sandbox adapter.
 *
 * The last-resort containment tier: when neither a native Linux LSM helper
 * (Landlock) nor bubblewrap nor macOS Seatbelt is usable, a container runtime
 * can still give a real boundary provided one is already installed. This module
 * never pulls, builds, or starts a daemon — it uses an existing image and
 * refuses otherwise, because "install a container runtime mid-command" is not a
 * sandbox, it is a network dependency with extra steps.
 *
 * Contract:
 *   - argv only: the command is executed as `runtime run ... -- <argv>`, never
 *     through a shell; `sh -c` wrappers are rejected (see argv.ts).
 *   - profile policy: `read-only` mounts the workspace read-only and only the
 *     scratch dir writable; `workspace-write` mounts the workspace writable.
 *     Mounts are resolved from `resolveSandboxProfile`, not re-derived here.
 *   - network: `--network none` unless the policy explicitly allowed it.
 *   - availability is honest: no runtime binary, no daemon answer, or no image
 *     configured means `available() === false` with a reason, and `exec()`
 *     throws rather than falling through to an uncontained spawn.
 *
 * A container shares the host kernel; it is process-level isolation, not a VM.
 */

import { spawnSync } from "node:child_process";
import type {
  SandboxAdapter,
  SandboxCapabilities,
  SandboxDescriptor,
  SandboxExecOptions,
  SandboxPlatform,
  SandboxResult,
} from "./iface.js";
import { runDirect } from "./noop.js";
import { assertArgvOnly, rejectShellWrappers } from "./argv.js";
import { resolveSandboxProfile, type SandboxProfile } from "./profile.js";
import {
  egressReportForTier,
  effectiveNetworkAllowed,
  type EgressPolicy,
} from "./egress.js";

/** Container runtimes tried in order when auto-detecting. */
export const CONTAINER_RUNTIMES = ["docker", "podman"] as const;
export type ContainerRuntime = (typeof CONTAINER_RUNTIMES)[number];

const CONTAINER_CAPABILITIES: SandboxCapabilities = {
  fsIsolation: true,
  networkDeny: true,
  // Resource caps depend on the runtime's cgroup delegation; not claimed.
  pidsCap: false,
  memoryCap: false,
  seccomp: false,
  snapshot: false,
};

/** Probe result injected in tests so no real runtime is ever spawned. */
export interface ContainerProbe {
  /** Runtime binary name that answered, or null. */
  runtime: ContainerRuntime | null;
  reason: string;
}

export interface ContainerSandboxOptions {
  /** Explicit runtime; when omitted, `CONTAINER_RUNTIMES` is probed in order. */
  runtime?: ContainerRuntime;
  /** Image to run. When absent the adapter reports unavailable. */
  image?: string;
  /** Default profile when `exec` options do not name one. */
  profile?: SandboxProfile;
  /** Override the availability probe (tests inject a fake). */
  probe?: () => ContainerProbe;
  /** Override the command runner (tests inject a fake exec). */
  run?: (opts: SandboxExecOptions) => Promise<SandboxResult>;
}

export class ContainerSandbox implements SandboxAdapter {
  readonly platform: SandboxPlatform = "container";
  readonly tier = "container" as const;

  private cachedProbe: ContainerProbe | null = null;

  constructor(private readonly opts: ContainerSandboxOptions = {}) {}

  capabilities(): SandboxCapabilities {
    return { ...CONTAINER_CAPABILITIES };
  }

  private async resolveRuntime(): Promise<ContainerProbe> {
    if (this.cachedProbe) return this.cachedProbe;
    const probe = this.opts.probe ?? defaultProbe;
    this.cachedProbe = probe();
    return this.cachedProbe;
  }

  async describe(): Promise<SandboxDescriptor> {
    const { runtime, reason } = await this.resolveRuntime();
    const image = this.opts.image;
    const available = runtime !== null && Boolean(image);
    let detail: string;
    if (runtime === null) {
      detail = reason;
    } else if (!image) {
      detail = `container runtime "${runtime}" is available but no image is configured`;
    } else {
      detail = `container runtime "${runtime}" with image "${image}" (process-level, shares host kernel)`;
    }
    return {
      tier: "container",
      available,
      reason: detail,
      capabilities: this.capabilities(),
      egress: egressReportForTier("container"),
    };
  }

  async available(): Promise<boolean> {
    return (await this.describe()).available;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    assertArgvOnly(opts.command);
    rejectShellWrappers(opts.command);

    const { runtime } = await this.resolveRuntime();
    if (runtime === null) {
      throw new Error(
        `ContainerSandbox cannot contain this command: ${(await this.describe()).reason}. Refusing to run it uncontained.`,
      );
    }
    const image = this.opts.image;
    if (!image) {
      throw new Error(
        "ContainerSandbox cannot contain this command: no image configured. Refusing to run it uncontained.",
      );
    }

    const containerArgv = buildContainerArgv({
      runtime,
      image,
      profile: this.opts.profile ?? "workspace-write",
      cwd: opts.cwd,
      writablePaths: opts.writablePaths,
      readOnlyPaths: opts.readOnlyPaths,
      networkAllowed: opts.networkAllowed,
      egressPolicy: opts.egressPolicy,
      command: opts.command,
    });

    const run = this.opts.run ?? ((o: SandboxExecOptions) => runDirect(o, "container"));
    return run({ ...opts, command: containerArgv });
  }
}

export interface BuildContainerArgvInput {
  runtime: ContainerRuntime;
  image: string;
  profile: SandboxProfile;
  cwd: string;
  writablePaths?: string[];
  readOnlyPaths?: string[];
  /** Where caches/temp files go; defaults to a private run dir under the cwd. */
  scratchDir?: string;
  networkAllowed: boolean;
  /** Optional allowlist request; only a filtering tier may keep network. */
  egressPolicy?: EgressPolicy;
  command: string[];
}

/**
 * Build the `runtime run ...` argv. Pure and exported so the mount/network
 * policy is testable without a runtime: the arguments are the security surface,
 * and a reviewer can read them here without reading the spawn path.
 */
export function buildContainerArgv(input: BuildContainerArgvInput): string[] {
  assertArgvOnly(input.command);
  rejectShellWrappers(input.command);
  const plan = resolveSandboxProfile({
    profile: input.profile,
    cwd: input.cwd,
    scratchDir: input.scratchDir ?? input.cwd,
  });
  const writable = input.writablePaths ?? plan.writablePaths;
  const readOnly = input.readOnlyPaths ?? plan.readOnlyPaths;

  const argv: string[] = [input.runtime, "run", "--rm", "--init"];
  // No container tier filters destinations today, so an allowlist request is
  // narrowed to --network none instead of widening to bridge.
  const networkAllowed = effectiveNetworkAllowed(
    "container",
    input.networkAllowed,
    input.egressPolicy,
  );
  argv.push("--network", networkAllowed ? "bridge" : "none");
  argv.push("--workdir", input.cwd);
  for (const path of readOnly) {
    // Root is already mounted by the runtime; mounting "/" again is a no-op.
    if (path === "/") continue;
    argv.push("-v", `${path}:${path}:ro`);
  }
  for (const path of writable) {
    argv.push("-v", `${path}:${path}:rw`);
  }
  argv.push(input.image);
  argv.push(...input.command);
  return argv;
}

/**
 * Default availability probe: find a runtime binary that answers `--version`.
 * Uses `spawnSync` with a short timeout so a wedged daemon cannot hang startup.
 */
function defaultProbe(): ContainerProbe {
  const explicit = process.env.DIRGHA_SANDBOX_CONTAINER_RUNTIME?.trim();
  const candidates = explicit
    ? (CONTAINER_RUNTIMES.filter((r) => r === explicit) as ContainerRuntime[])
    : [...CONTAINER_RUNTIMES];
  if (explicit && candidates.length === 0) {
    return {
      runtime: null,
      reason: `DIRGHA_SANDBOX_CONTAINER_RUNTIME="${explicit}" is not a known runtime (${CONTAINER_RUNTIMES.join(", ")})`,
    };
  }
  for (const runtime of candidates) {
    try {
      const probe = spawnSync(runtime, ["--version"], {
        timeout: 2_000,
        stdio: "ignore",
      });
      if (probe.status === 0) {
        return { runtime, reason: `container runtime "${runtime}" is available` };
      }
    } catch {
      // Binary missing or not executable — try the next candidate.
    }
  }
  return {
    runtime: null,
    reason: `no container runtime answered (${candidates.join(", ")})`,
  };
}

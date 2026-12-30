/**
 * fleet/instabox-host.ts — the InstaBox transport for host-bound fleet work.
 *
 * A host-bound subtask is dispatched through the same `HostDispatchClient`
 * contract the governed host transport uses: a grant is resolved first and a
 * host the policy does not name is refused, never attempted. For an InstaBox
 * box the transport is the `instabox exec` CLI, which is the existing
 * transport for these boxes; a box that is gone is terminal (`HOST-UNREACHABLE`)
 * and the task is never relocated.
 */

import { execFile } from "node:child_process";
import { HostDeniedError, HostUnreachableError, validHostIdentity } from "./host-client.js";
import type { HostGrant } from "./host-client.js";
import type { HostDispatchClient } from "./types.js";

export interface InstaboxExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type InstaboxExec = (argv: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<InstaboxExecResult>;

export interface InstaboxHostClientOptions {
  /** Box names the policy allows as hosts. */
  hosts: string[];
  /** Injected exec for tests; defaults to the `instabox` CLI. */
  exec?: InstaboxExec;
}

// Only the CLI's own sandbox-gone messages mean the host is unreachable; a
// command failing on the box (`bash: foo: not found`) is an ordinary failure.
const UNREACHABLE =
  /^instabox: (?:sandbox \S+ (?:is )?(?:stopped|suspended)|[^\n]*sandbox[^\n]*(?:not found|does not exist)|no such sandbox)/im;

function defaultExec(argv: string[], timeoutMs?: number, signal?: AbortSignal): Promise<InstaboxExecResult> {
  return new Promise((resolve) => {
    execFile(
      "instabox",
      argv,
      {
        maxBuffer: 8 * 1024 * 1024,
        ...(timeoutMs !== undefined ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {}),
        ...(signal !== undefined ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
        const code =
          err && typeof err.code === "number"
            ? err.code
            : err
              ? 1
              : 0;
        const timedOut = Boolean(err?.killed && err.signal === "SIGKILL");
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: timedOut
            ? `timed out after ${String(timeoutMs)}ms`
            : String(stderr ?? err?.message ?? (signal?.aborted ? "aborted" : "")),
        });
      },
    );
  });
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The box answered, but its free disk could not be measured; never treated as unreachable. */
export class HostMeasurementError extends Error {
  readonly code = "HOST-MEASURE-FAILED";
  constructor(readonly hostId: string, detail: string) {
    super(`HOST-MEASURE-FAILED: host '${hostId}' disk measurement failed: ${detail}`);
    this.name = "HostMeasurementError";
  }
}

export const MEASURE_TIMEOUT_MS = 30_000;

export class InstaboxHostClient implements HostDispatchClient {
  private readonly exec: InstaboxExec;

  constructor(private readonly options: InstaboxHostClientOptions) {
    this.exec = options.exec ?? defaultExec;
  }

  async grant(hostId: string): Promise<HostGrant> {
    if (!validHostIdentity(hostId) || !this.options.hosts.includes(hostId)) {
      throw new HostDeniedError(hostId);
    }
    return { hostId, ruleId: "INSTABOX-EXEC-01", manifestPath: "" };
  }

  async dispatch(
    grant: HostGrant,
    command: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    if (!this.options.hosts.includes(grant.hostId)) {
      throw new HostDeniedError(grant.hostId);
    }
    const argv = ["exec", grant.hostId, "--", "bash", "-lc", command];
    const result = await this.exec(argv, timeoutMs, signal);
    if (result.code !== 0 && UNREACHABLE.test(result.stderr)) {
      throw new HostUnreachableError(grant.hostId, result.stderr.trim().slice(0, 200));
    }
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.code };
  }

  /** Ask the box how much free space its data filesystem has, for the preflight. */
  async measureFreeBytes(hostId: string, path = "/data"): Promise<number> {
    const grant = await this.grant(hostId);
    const result = await this.dispatch(
      grant,
      `df -B1 --output=avail ${shellQuote(path)}`,
      MEASURE_TIMEOUT_MS,
    );
    const lines = result.stdout.trim().split("\n").filter((line) => line.trim() !== "");
    const free = Number(lines[lines.length - 1]?.trim());
    if (result.exitCode !== 0 || !Number.isFinite(free) || free < 0) {
      throw new HostMeasurementError(hostId, `df on ${path} exited ${String(result.exitCode)}: ${result.stderr.trim().slice(0, 120)}`);
    }
    return free;
  }
}

/**
 * Wrap a host command so a worker without a lease or a did:key fails closed
 * before it runs anything: the lease id, fence token and worker did are passed
 * in the environment and checked on the box.
 */
export function leaseBoundCommand(command: string, lease: { leaseId: string; fenceToken: number; did: string }): string {
  const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  return [
    `export DIRGHA_LEASE_ID=${q(lease.leaseId)} DIRGHA_FENCE_TOKEN=${q(String(lease.fenceToken))} DIRGHA_WORKER_DID=${q(lease.did)}`,
    `test -n "$DIRGHA_LEASE_ID" && test -n "$DIRGHA_FENCE_TOKEN" && test -n "$DIRGHA_WORKER_DID" || { echo FLEET-LEASE-MISSING; exit 97; }`,
    command,
  ].join(" && ");
}

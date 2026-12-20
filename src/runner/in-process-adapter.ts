/**
 * In-process execution adapter: runs the job on the host as the current
 * user with the caller's environment. No containment is claimed
 * (`isolationTier: "none"`); it is the default adapter and the baseline
 * the sandbox adapter is compared against.
 *
 * The exec function is injectable so tests can count spawns without
 * starting children, and so a caller can install a different host
 * executor while keeping the adapter contract.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { SandboxExecOptions, SandboxResult } from "../safety/sandbox/iface.js";
import { runDirect } from "../safety/sandbox/noop.js";
import type {
  AdapterContext,
  AdapterJob,
  AdapterResult,
  RunnerAdapter,
  RunnerCapabilities,
} from "./iface.js";

export type HostExec = (
  opts: SandboxExecOptions,
  platform: "noop",
) => Promise<SandboxResult>;

export interface InProcessAdapterOptions {
  exec?: HostExec;
  platform?: string;
}

export class InProcessAdapter implements RunnerAdapter {
  readonly name = "in-process";
  private readonly exec: HostExec;
  private readonly platformLabel: string;

  constructor(opts: InProcessAdapterOptions = {}) {
    this.exec = opts.exec ?? runDirect;
    this.platformLabel = opts.platform ?? process.platform;
  }

  capabilities(): RunnerCapabilities {
    return {
      adapter: this.name,
      isolationTier: "none",
      platform: this.platformLabel,
      streaming: false,
      cancel: true,
      durable: false,
      fileMaterialization: true,
      worktreeMaterialization: true,
      snapshot: false,
      network: "allow",
      secrets: false,
      maxConcurrency: null,
    };
  }

  async execute(job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> {
    const result = await this.exec(
      {
        command: job.command,
        cwd: job.cwd,
        env: job.env,
        writablePaths: job.writablePaths,
        readOnlyPaths: job.readOnlyPaths,
        // Host execution has no containment to negotiate.
        networkAllowed: true,
        timeoutMs: job.timeoutMs,
        signal: ctx.signal,
      },
      "noop",
    );
    if (result.stdout.length > 0) ctx.onOutput({ stream: "stdout", text: result.stdout });
    if (result.stderr.length > 0) ctx.onOutput({ stream: "stderr", text: result.stderr });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  }
}

/**
 * Sandbox execution adapter: wraps the existing `src/safety/sandbox`
 * policy + exec path so a durable runner job is contained by the same
 * rules as shell/git tools.
 *
 * Fail-closed contract (same as the tool path):
 *   - policy enabled ("auto"/"strict") and no real, available adapter
 *     -> refuse, never fall back to host execution;
 *   - network is denied unless the policy explicitly opted in (and
 *     "strict" never allows it);
 *   - an unknown adapter name is a configuration error, not a silent
 *     downgrade (selectSandbox already refuses it; this adapter also
 *     refuses a null adapter under an enabled policy).
 *
 * The capability descriptor is the matrix consumers match against:
 * isolation tier, platform, network posture, snapshot/secrets support.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { SandboxAdapter as PlatformSandbox } from "../safety/sandbox/iface.js";
import { NoopSandbox } from "../safety/sandbox/noop.js";
import {
  isSandboxEnabled,
  resolveSandboxPolicy,
  sandboxReady,
  sandboxRefusal,
  type ResolveSandboxPolicyInput,
  type SandboxPolicy,
} from "../safety/sandbox/policy.js";
import type {
  AdapterContext,
  AdapterJob,
  AdapterResult,
  IsolationTier,
  NetworkPosture,
  RunnerAdapter,
  RunnerCapabilities,
} from "./iface.js";

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

export interface SandboxAdapterOptions {
  /** Platform sandbox, or null when none could be selected. */
  adapter: PlatformSandbox | null;
  /** Policy or resolver input; resolved through `resolveSandboxPolicy`. */
  policy?: SandboxPolicy | ResolveSandboxPolicyInput;
  /** Environment used only when `policy` is a resolver input without env. */
  env?: Record<string, string | undefined>;
  /** Default writable paths for a job (defaults to the job cwd). */
  writablePaths?: (job: AdapterJob) => string[];
}

function resolvePolicy(
  opts: SandboxAdapterOptions,
): SandboxPolicy {
  const policy = opts.policy;
  if (policy && "mode" in policy && "networkAllowed" in policy) {
    return resolveSandboxPolicy({
      mode: policy.mode,
      networkAllowed: policy.networkAllowed,
      env: {},
    });
  }
  return resolveSandboxPolicy({
    ...(policy as ResolveSandboxPolicyInput | undefined),
    env: (policy as ResolveSandboxPolicyInput | undefined)?.env ?? opts.env ?? {},
  });
}

export class SandboxAdapter implements RunnerAdapter {
  readonly name = "sandbox";
  private readonly opts: SandboxAdapterOptions;

  constructor(opts: SandboxAdapterOptions) {
    this.opts = opts;
  }

  private policy(): SandboxPolicy {
    return resolvePolicy(this.opts);
  }

  private isolationTier(policy: SandboxPolicy): IsolationTier {
    if (policy.mode === "off") return "none";
    const adapter = this.opts.adapter;
    if (!adapter || adapter.platform === "noop") return "none";
    return "sandbox";
  }

  private network(policy: SandboxPolicy): NetworkPosture {
    if (policy.mode === "off") return "allow";
    return policy.networkAllowed ? "allow" : "deny";
  }

  capabilities(): RunnerCapabilities {
    const policy = this.policy();
    const adapter = this.opts.adapter;
    const platform = adapter?.platform ?? "none";
    return {
      adapter: this.name,
      isolationTier: this.isolationTier(policy),
      platform,
      streaming: false,
      cancel: true,
      durable: false,
      fileMaterialization: true,
      worktreeMaterialization: true,
      snapshot: false,
      network: this.network(policy),
      secrets: false,
      maxConcurrency: null,
    };
  }

  async execute(job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> {
    const policy = this.policy();
    const adapter = this.opts.adapter;

    if (isSandboxEnabled(policy)) {
      if (!(await sandboxReady(adapter))) {
        throw new SandboxUnavailableError(sandboxRefusal(policy, adapter));
      }
    }

    const effective: PlatformSandbox =
      policy.mode === "off" ? adapter ?? new NoopSandbox() : (adapter as PlatformSandbox);

    const writablePaths = this.opts.writablePaths?.(job) ?? job.writablePaths;
    const result = await effective.exec({
      command: job.command,
      cwd: job.cwd,
      env: job.env,
      writablePaths,
      readOnlyPaths: job.readOnlyPaths,
      // Off means host behaviour (network available); an enabled policy
      // only opens network when it explicitly opted in.
      networkAllowed: policy.mode === "off" ? true : policy.networkAllowed,
      timeoutMs: job.timeoutMs,
      signal: ctx.signal,
    });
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

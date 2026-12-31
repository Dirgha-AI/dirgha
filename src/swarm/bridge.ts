/**
 * swarm/bridge.ts — TypeScript bridge to the Python DAG control plane's
 * `dag swarm` commands (SwarmSpec v1 validate/plan, shared-host runtime,
 * run-store status and offline attempt-receipt verification).
 *
 * Every call runs `dag_ctl --state-dir <dir> --json swarm ...` and fails
 * closed with a `SwarmCommandError` carrying the backend's error code.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface SwarmExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type SwarmExec = (argv: string[]) => Promise<SwarmExecResult>;

export class SwarmCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "SwarmCommandError";
  }
}

export interface SwarmBridgeOptions {
  stateDir: string;
  /** Test seam: receives the full argv (without the state-dir/--json prefix). */
  exec?: SwarmExec;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface SwarmValidateResult {
  valid: true;
  schema: string;
  id: string;
  root_dag_id: string;
  spec_sha256: string;
  node_count: number;
}

export interface SwarmPlanResult {
  schema: string;
  spec_sha256: string;
  id: string;
  root_dag_id: string;
  adapter: string;
  node_count: number;
  waves: string[][];
  expected_calls: number;
  expected_tokens: number;
  cost_ceiling_usd: number;
  concurrency: number;
  within_budget: boolean;
}

export interface SwarmRunOptions {
  adapter?: "local" | "shared-host";
  workers?: number;
  workdir?: string;
  repo?: string;
  ttlS?: number;
  timeoutS?: number;
}

export interface SwarmRunResult {
  run_id: string;
  root_dag_id: string;
  state: string;
  nodes: Record<string, number>;
  reassigned: string[];
  orphans: string[];
  receipt_count: number;
  workers: number;
  timed_out?: boolean;
}

export interface SwarmStatusResult {
  run_id: string;
  root_dag_id: string;
  state: string;
  nodes: Record<string, number>;
  active_leases: Array<{ lease_id: string; node_id: string; worker: string; expires_at_ms: number }>;
  receipt_count: number;
}

export interface SwarmVerifyResult {
  verified: true;
  root_dag_id: string;
  receipt_count: number;
  message_count: number;
  head_sha256: string | null;
}

export function orchestratorSourceDir(): string {
  return resolve(fileURLToPath(new URL(".", import.meta.url)), "../../packages/orchestrator/src");
}

/** `DIRGHA_DAG_BIN` when set, otherwise `python3 -m dag_ctl` with the in-repo orchestrator on PYTHONPATH. */
export function resolveSwarmInvocation(env: NodeJS.ProcessEnv = process.env): {
  command: string;
  prefix: string[];
  env: NodeJS.ProcessEnv;
} {
  const configured = env.DIRGHA_DAG_BIN?.trim();
  return {
    command: configured || (process.platform === "win32" ? "python" : "python3"),
    prefix: configured ? [] : ["-m", "dag_ctl"],
    env: {
      ...env,
      PYTHONPATH: [env.PYTHONPATH, orchestratorSourceDir()].filter(Boolean).join(delimiter),
    },
  };
}

export function defaultSwarmExec(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): SwarmExec {
  const invocation = resolveSwarmInvocation(env);
  return (argv) =>
    new Promise((resolveExec) => {
      execFile(
        invocation.command,
        [...invocation.prefix, ...argv],
        { env: invocation.env, cwd, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : error
                ? 1
                : 0;
          resolveExec({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error?.message ?? "") });
        },
      );
    });
}

export class SwarmBridge {
  readonly stateDir: string;
  private readonly exec: SwarmExec;

  constructor(options: SwarmBridgeOptions) {
    this.stateDir = options.stateDir;
    this.exec = options.exec ?? defaultSwarmExec(options.env ?? process.env, options.cwd);
  }

  private async call<T>(args: string[]): Promise<T> {
    const result = await this.exec(["--state-dir", this.stateDir, "--json", ...args]);
    let payload: {
      ok?: boolean;
      result?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    try {
      payload = JSON.parse(result.stdout.trim() || "{}");
    } catch {
      throw new SwarmCommandError(
        "swarm_bad_output",
        `dag_ctl did not return JSON (exit ${result.code}): ${result.stderr.slice(0, 200)}`,
      );
    }
    if (result.code !== 0 || payload.ok !== true) {
      throw new SwarmCommandError(
        payload.error?.code ?? "swarm_command_failed",
        payload.error?.message ?? `dag_ctl exited ${result.code}`,
        payload.error?.details ?? {},
      );
    }
    return payload.result as T;
  }

  validate(spec: string): Promise<SwarmValidateResult> {
    return this.call(["swarm", "validate", spec]);
  }

  plan(spec: string): Promise<SwarmPlanResult> {
    return this.call(["swarm", "plan", spec]);
  }

  run(spec: string, options: SwarmRunOptions = {}): Promise<SwarmRunResult> {
    const args = ["swarm", "run", spec];
    if (options.adapter !== undefined) args.push("--adapter", options.adapter);
    if (options.workers !== undefined) args.push("--workers", String(options.workers));
    if (options.workdir !== undefined) args.push("--workdir", options.workdir);
    if (options.repo !== undefined) args.push("--repo", options.repo);
    if (options.ttlS !== undefined) args.push("--ttl-s", String(options.ttlS));
    if (options.timeoutS !== undefined) args.push("--timeout-s", String(options.timeoutS));
    return this.call(args);
  }

  status(root: string): Promise<SwarmStatusResult> {
    return this.call(["swarm", "store", "status", "--root", root]);
  }

  verify(dir: string): Promise<SwarmVerifyResult> {
    return this.call(["swarm", "verify", "--dir", dir]);
  }
}

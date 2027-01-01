/**
 * Agent execution bridge.
 *
 * The existing agent path (shell tool) can route a command through the
 * durable runner behind `DIRGHA_DURABLE_RUNNER=1`. Default is off and the
 * shell tool keeps its current behaviour byte-for-byte. The bridge owns the
 * flag, the shared runner instance (file journal under the workspace), and
 * the submit → stream → summarize loop.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { selectSandbox } from "../safety/sandbox/select.js";
import { isSandboxEnabled, resolveSandboxPolicy, type SandboxPolicy } from "../safety/sandbox/policy.js";
import type { SandboxAdapter as PlatformSandbox } from "../safety/sandbox/iface.js";
import type { Runner, RunnerEvent, RunnerRunStatus } from "./iface.js";
import { dedupeRunnerEvents } from "./iface.js";
import { DurableRunner } from "./durable-runner.js";
import { FileJournalStore } from "./journal.js";
import { InProcessAdapter } from "./in-process-adapter.js";
import { SandboxAdapter } from "./sandbox-adapter.js";

export const DURABLE_RUNNER_ENV = "DIRGHA_DURABLE_RUNNER";

/** The flag is opt-in: only the exact value "1" enables the runner path. */
export function durableRunnerEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[DURABLE_RUNNER_ENV] === "1";
}

export interface AgentRunnerOptions {
  /** Root for journal + workspaces (default `<cwd>/.dirgha/runner`). */
  workspaceRoot?: string;
  env?: Record<string, string | undefined>;
  maxConcurrent?: number;
  /** Injected platform sandbox (defaults to selectSandbox). */
  sandbox?: PlatformSandbox | null;
  /**
   * Sandbox policy that overrides env resolution (the tool executor passes
   * the policy it resolved, including a policy forced by the permission
   * engine). Without it the runner resolves DIRGHA_SANDBOX_* itself.
   */
  policy?: SandboxPolicy;
}

let sharedRunner: Promise<Runner> | null = null;
let sharedKey = "";

async function resolvePlatformSandbox(
  opts: AgentRunnerOptions,
): Promise<PlatformSandbox | null> {
  if (opts.sandbox !== undefined) return opts.sandbox;
  try {
    return await selectSandbox();
  } catch {
    return null;
  }
}

export async function getAgentRunner(opts: AgentRunnerOptions = {}): Promise<Runner> {
  const workspaceRoot = opts.workspaceRoot ?? join(process.cwd(), ".dirgha", "runner");
  // The policy is part of the cache key: a strict headless executor must
  // never reuse a runner created under a looser policy (and vice versa).
  const key = `${workspaceRoot}|${opts.policy ? `${opts.policy.mode}|${opts.policy.networkAllowed}` : "env"}`;
  if (sharedRunner && sharedKey === key) return sharedRunner;
  if (sharedRunner && sharedKey !== key) {
    const previous = sharedRunner;
    sharedRunner = null;
    void previous.then((runner) => runner.close?.()).catch(() => undefined);
  }
  sharedKey = key;
  sharedRunner = (async () => {
    const env = opts.env ?? process.env;
    const policy = opts.policy ?? resolveSandboxPolicy({ env });
    const adapter = isSandboxEnabled(policy)
      ? new SandboxAdapter({ adapter: await resolvePlatformSandbox(opts), policy })
      : new InProcessAdapter();
    const runner = new DurableRunner({
      store: new FileJournalStore({ dir: join(workspaceRoot, "journal") }),
      adapter,
      workspaceRoot: join(workspaceRoot, "workspaces"),
      maxConcurrent: opts.maxConcurrent ?? 2,
      cleanupWorkspaces: true,
    });
    await runner.recover();
    return runner;
  })();
  return sharedRunner;
}

/** Test hook: drop the cached runner. */
export function resetAgentRunnerForTests(): void {
  sharedRunner = null;
  sharedKey = "";
}

export interface RunCommandOptions {
  command: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Idempotency key; defaults to a fresh UUID per invocation. */
  runKey?: string;
  /**
   * Names of env keys whose values came from the sandbox secret broker.
   * Names only: the runner journals their values as `[redacted]` and
   * keeps them in memory for this process only.
   */
  secretEnvKeys?: string[];
}

export interface RunnerCommandResult {
  runId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  status: RunnerRunStatus;
  timedOut: boolean;
}

/**
 * Submit one command and collect its events until it is terminal.
 * Consumer-side dedupe is applied because delivery is at-least-once.
 */
export async function runCommandThroughRunner(
  runner: Runner,
  opts: RunCommandOptions,
): Promise<RunnerCommandResult> {
  const runKey = opts.runKey ?? `agent-shell:${randomUUID()}`;
  const submitted = await runner.submit({
    runKey,
    command: opts.command,
    cwd: opts.cwd,
    env: opts.env,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.secretEnvKeys && opts.secretEnvKeys.length > 0
      ? { secretEnvKeys: opts.secretEnvKeys }
      : {}),
    metadata: { source: "agent-shell" },
  });

  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  let status: RunnerRunStatus = submitted.status;
  let timedOut = false;

  const streamOpts = opts.signal ? { signal: opts.signal } : {};
  for await (const event of dedupeRunnerEvents(runner.stream(submitted.runId, streamOpts))) {
    if (event.type === "run.output") {
      const data = event.data as { stream?: string; text?: string } | undefined;
      if (data?.stream === "stderr") stderr += data.text ?? "";
      else stdout += data?.text ?? "";
      continue;
    }
    if (event.type === "run.succeeded") {
      exitCode = Number(event.data?.exitCode ?? 0);
      status = "succeeded";
      break;
    }
    if (event.type === "run.failed") {
      exitCode = -1;
      status = "failed";
      timedOut = event.data?.errorClass === "timeout";
      stderr += stderr.length > 0 ? "" : String(event.data?.error ?? "run failed");
      break;
    }
    if (event.type === "run.cancelled") {
      exitCode = 130;
      status = "cancelled";
      break;
    }
  }
  const info = await runner.status(submitted.runId);
  if (info && info.status !== status) status = info.status;
  return { runId: submitted.runId, exitCode, stdout, stderr, status, timedOut };
}

/** Compact one-line summary used by tool output formatting. */
export function summarizeRunnerEvents(events: readonly RunnerEvent[]): string {
  const terminal = [...events].reverse().find((event) => event.type.startsWith("run.") && event.type !== "run.output");
  return terminal ? `${terminal.type}@${terminal.seq}` : "no-events";
}

/**
 * Runner + Sandbox adapter contract.
 *
 * One execution contract for every place Dirgha runs work: the in-process
 * adapter (host execution, no containment), the sandbox adapter (wraps the
 * existing `src/safety/sandbox` policy/exec path), and future remote or
 * microVM adapters. A `Runner` is an adapter plus durability: submit is
 * idempotent by run key, state survives a crash through a journal, events
 * are at-least-once (consumers dedupe on `runId:seq`), and cancellation is
 * cooperative through an AbortSignal.
 *
 * Licensed under the Apache License, Version 2.0.
 */

/** How strongly the adapter contains the executed work. */
export type IsolationTier = "none" | "process" | "sandbox";

/** Network posture the adapter can offer a run. */
export type NetworkPosture = "deny" | "allow" | "policy";

/**
 * Capability descriptor. Consumers match a job against this before
 * submitting (`RunnerSubmitRequest.requiredCapabilities`) instead of
 * assuming every adapter can do everything. Fields describe the adapter
 * as configured; `durable`/`streaming`/`cancel` are provided by the
 * durable runner wrapper, not the raw adapter.
 */
export interface RunnerCapabilities {
  /** Stable adapter name (`in-process`, `sandbox`, ...). */
  readonly adapter: string;
  readonly isolationTier: IsolationTier;
  /** Platform label (`linux`, `darwin`, `win32`, `linux-bwrap`, ...). */
  readonly platform: string;
  /** Run events can be streamed. */
  readonly streaming: boolean;
  /** An in-flight run can be cancelled. */
  readonly cancel: boolean;
  /** Run state survives a crash and resumes from the last checkpoint. */
  readonly durable: boolean;
  /** `files` in a submit request can be materialized into the workspace. */
  readonly fileMaterialization: boolean;
  /** An existing git worktree can be used as the run's working directory. */
  readonly worktreeMaterialization: boolean;
  /** Filesystem snapshot/restore is available. */
  readonly snapshot: boolean;
  readonly network: NetworkPosture;
  /** Per-session secret injection is available (not just env passing). */
  readonly secrets: boolean;
  /** Maximum concurrent runs, or null when unbounded/unknown. */
  readonly maxConcurrency: number | null;
}

/** A file to materialize inside the run workspace before execution. */
export interface RunnerFile {
  /** Relative path inside the workspace. Absolute or escaping paths are refused. */
  path: string;
  content: string | Uint8Array;
  /** POSIX mode bits for the written file. */
  mode?: number;
}

/** Bounded retry policy. Delay is `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`. */
export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** Capabilities a job requires; a mismatch is refused at submit time. */
export interface RequiredCapabilities {
  isolationTier?: IsolationTier;
  network?: NetworkPosture;
  snapshot?: boolean;
  secrets?: boolean;
  platform?: string;
}

/** Submit request. The run key is the idempotency key. */
export interface RunnerSubmitRequest {
  /** Caller-chosen idempotency key. Same key returns the same run. */
  runKey: string;
  /** argv, never a shell string (adapters do not re-parse). */
  command: string[];
  /** Working directory. Defaults to the runner-managed workspace. */
  cwd?: string;
  /** Existing worktree to use as working directory (validated). */
  worktree?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxAttempts?: number;
  retry?: Partial<RetryPolicy>;
  /** Files materialized into the workspace before the first attempt. */
  files?: RunnerFile[];
  metadata?: Record<string, string>;
  /** Workspace identity for per-workspace concurrency limits. */
  workspaceId?: string;
  /** Higher runs first among ready queued runs. Default 0. */
  priority?: number;
  requiredCapabilities?: RequiredCapabilities;
  /** Initial checkpoint, e.g. when the caller already has progress state. */
  checkpoint?: unknown;
  /**
   * Names of env keys in `env` whose values are secrets. Names only —
   * never values. The runner always journals these keys as
   * `[redacted]` (in addition to the `secretEnvKeys` constructor list
   * and the key-name heuristic), keeps the live value in process
   * memory for this attempt only, and fails closed on resume when the
   * value is gone.
   */
  secretEnvKeys?: string[];
}

export type RunnerRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface RunnerSubmitResult {
  runId: string;
  runKey: string;
  /** True when an existing run was returned instead of creating a new one. */
  deduped: boolean;
  status: RunnerRunStatus;
}

export interface RunnerRunInfo {
  runId: string;
  runKey: string;
  status: RunnerRunStatus;
  attempt: number;
  maxAttempts: number;
  checkpointSeq: number;
  checkpoint: unknown;
  error?: string;
  exitCode?: number;
  workspaceId: string;
  createdAt: string;
  updatedAt: string;
}

export interface RunnerCancelResult {
  /** True only for the call that performed the cancellation. */
  cancelled: boolean;
  status: RunnerRunStatus;
}

export type RunnerEventType =
  | "run.queued"
  | "run.started"
  | "run.output"
  | "run.checkpoint"
  | "run.waiting"
  | "run.signal"
  | "run.retrying"
  | "run.succeeded"
  | "run.failed"
  | "run.cancelled";

/**
 * One run event. `seq` is monotonic per run; consumers dedupe on
 * `runnerEventId(event)` because delivery is at-least-once.
 */
export interface RunnerEvent {
  runId: string;
  runKey: string;
  seq: number;
  type: RunnerEventType;
  at: string;
  attempt: number;
  data?: Record<string, unknown>;
}

export interface RunnerStreamOptions {
  /** Replay persisted events with seq greater than this value first. */
  fromSeq?: number;
  signal?: AbortSignal;
}

/**
 * The one runner interface. Implementations: `DurableRunner` over an
 * adapter (in-process/sandbox/...).
 */
export interface Runner {
  capabilities(): RunnerCapabilities;
  submit(req: RunnerSubmitRequest): Promise<RunnerSubmitResult>;
  status(runId: string): Promise<RunnerRunInfo | null>;
  stream(runId: string, opts?: RunnerStreamOptions): AsyncIterable<RunnerEvent>;
  cancel(runId: string, reason?: string): Promise<RunnerCancelResult>;
  /** Release timers and stream subscribers. Does not delete run state. */
  close?(): Promise<void>;
}

// ── Adapter contract ────────────────────────────────────────────────

/** The immutable job an adapter receives for one attempt. */
export interface AdapterJob {
  runId: string;
  runKey: string;
  attempt: number;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Last durable checkpoint, or undefined on a fresh run. */
  checkpoint: unknown;
  writablePaths: string[];
  readOnlyPaths: string[];
  networkAllowed: boolean;
  metadata?: Record<string, string>;
}

export interface AdapterOutputChunk {
  stream: "stdout" | "stderr";
  text: string;
}

export interface AdapterWaitOptions {
  timeoutMs?: number;
}

export type AdapterWaitResult =
  | { name: string; payload: unknown; timedOut?: false }
  | { name: string; payload?: undefined; timedOut: true };

/**
 * Execution context. `checkpoint`, `waitForSignal` and `outbox` are
 * provided by the durable runner; adapters that only exec commands
 * simply ignore them.
 */
export interface AdapterContext {
  /** Aborted on cancel, timeout or runner shutdown. */
  signal: AbortSignal;
  onOutput(chunk: AdapterOutputChunk): void;
  /** Persist progress durably (journal append + fsync) before resolving. */
  checkpoint(state: unknown): Promise<void>;
  /**
   * Suspend until a matching signal arrives or the deadline passes. Does
   * NOT consume an attempt: a crash while waiting resumes as waiting.
   */
  waitForSignal(name: string, opts?: AdapterWaitOptions): Promise<AdapterWaitResult>;
  /**
   * Run a side effect at most once per key across retries and crash
   * resumes. A completed key returns its recorded result without
   * re-running the effect.
   */
  outbox<T>(key: string, effect: () => Promise<T>): Promise<T>;
}

export interface AdapterResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Raw execution adapter. Durability is layered on by `DurableRunner`. */
export interface RunnerAdapter {
  readonly name: string;
  capabilities(): RunnerCapabilities;
  execute(job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult>;
}

// ── Errors ─────────────────────────────────────────────────────────

export class RunnerCapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerCapabilityError";
  }
}

export class RunnerCancelError extends Error {
  constructor(message = "run cancelled") {
    super(message);
    this.name = "RunnerCancelError";
  }
}

export class RunnerCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerCheckpointError";
  }
}

export class RunnerJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerJournalError";
  }
}

/** Dedupe key for at-least-once event delivery. */
export function runnerEventId(event: Pick<RunnerEvent, "runId" | "seq">): string {
  return `${event.runId}:${event.seq}`;
}

/**
 * Consumer-side dedupe for at-least-once event streams. Keeps the seen set
 * across reconnects when the caller passes one in.
 */
export async function* dedupeRunnerEvents(
  events: AsyncIterable<RunnerEvent>,
  seen: Set<string> = new Set(),
): AsyncIterable<RunnerEvent> {
  for await (const event of events) {
    const id = runnerEventId(event);
    if (seen.has(id)) continue;
    seen.add(id);
    yield event;
  }
}

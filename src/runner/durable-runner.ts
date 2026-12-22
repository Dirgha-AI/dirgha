/**
 * Durable runner: one adapter, a crash-safe journal, idempotent submit,
 * at-least-once events, cancel, bounded retries with backoff, durable
 * waits and an outbox.
 *
 * Invariants:
 *   - A run is identified by its run key (idempotency). Submitting the same
 *     key twice returns the same run; nothing executes twice.
 *   - State is only advanced after the journal append resolved (fsync for
 *     the file store). A crash therefore resumes from the last durable
 *     record/checkpoint, never from memory.
 *   - Every journal record has a monotonic seq and eventSeq; event
 *     delivery is at-least-once and consumers dedupe with
 *     `dedupeRunnerEvents`.
 *   - A wait does not consume an attempt: the run unwinds, the wait is
 *     journaled, and a signal (or deadline) re-executes from checkpoint.
 *   - Retries are bounded (`maxAttempts`) and delayed by
 *     `min(maxDelayMs, baseDelayMs * 2^(attempt-1))`; the delay is
 *     journaled so a restart re-arms it (catch-up if it already passed).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AdapterContext,
  AdapterJob,
  AdapterResult,
  AdapterWaitOptions,
  AdapterWaitResult,
  RequiredCapabilities,
  RetryPolicy,
  Runner,
  RunnerAdapter,
  RunnerCancelResult,
  RunnerCapabilities,
  RunnerEvent,
  RunnerEventType,
  RunnerFile,
  RunnerRunInfo,
  RunnerRunStatus,
  RunnerStreamOptions,
  RunnerSubmitRequest,
  RunnerSubmitResult,
} from "./iface.js";
import {
  RunnerCancelError,
  RunnerCapabilityError,
  RunnerCheckpointError,
  RunnerJournalError,
} from "./iface.js";
import {
  Journal,
  MemoryJournalStore,
  type JournalRecord,
  type JournalStore,
} from "./journal.js";
import {
  MaterializeError,
  createRunWorkspace,
  materializeFiles,
  removeRunWorkspace,
  resolveWorktree,
} from "./materialize.js";

// ── Timers / clock ─────────────────────────────────────────────────

export interface RunnerTimer {
  schedule(delayMs: number, fn: () => void): () => void;
}

export const systemTimer: RunnerTimer = {
  schedule(delayMs, fn) {
    const handle = setTimeout(fn, Math.max(0, delayMs));
    // Never keep the process alive just for a retry timer.
    (handle as unknown as { unref?: () => void }).unref?.();
    return () => clearTimeout(handle);
  },
};

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
};
const DEFAULT_CHECKPOINT_MAX_BYTES = 64 * 1024;
const DEFAULT_CHECKPOINT_MAX_SEQ = 1_000_000;
const DEFAULT_OUTPUT_MAX_BYTES = 256 * 1024;

export interface DurableRunnerOptions {
  store: JournalStore;
  adapter: RunnerAdapter;
  /** Root for runner-created workspaces (default: OS temp dir). */
  workspaceRoot?: string;
  /** Extra roots a `worktree` may live under (workspaceRoot is always allowed). */
  allowedWorktreeRoots?: string[];
  clock?: () => Date;
  timers?: RunnerTimer;
  maxConcurrent?: number;
  /** Per-workspace concurrency cap; 0/undefined = unlimited. */
  maxPerWorkspace?: number;
  defaultTimeoutMs?: number;
  defaultMaxAttempts?: number;
  retry?: Partial<RetryPolicy>;
  /** Remove runner-owned workspaces when a run reaches a terminal state. */
  cleanupWorkspaces?: boolean;
  /** Extra env keys whose values must never reach the journal. */
  secretEnvKeys?: readonly string[];
  /** Override run-id derivation from the run key (tests/migration). */
  idForRunKey?: (runKey: string) => string;
  checkpointMaxBytes?: number;
  checkpointMaxSeq?: number;
  outputMaxBytesPerRun?: number;
}

export interface RunnerSignalOptions {
  /** Idempotency key for the signal; a duplicate is rejected. */
  signalKey?: string;
}

export interface RunnerSignalResult {
  accepted: boolean;
  duplicate?: boolean;
  reason?: string;
}

export interface RecoveryReport {
  scanned: number;
  resumed: number;
  waiting: number;
  terminal: number;
  errors: { runId: string; message: string }[];
}

export interface RecoverOptions {
  /**
   * Rehydrate a submit request (env/secrets/files) for a run found in the
   * journal. Persisted requests never carry secret env values.
   */
  resolveRequest?: (runKey: string) => RunnerSubmitRequest | undefined;
}

// ── Persisted request (secret-safe) ────────────────────────────────

interface StoredRequest {
  runKey: string;
  command: string[];
  cwd?: string;
  worktree?: string;
  env: Record<string, string>;
  redactedEnvKeys: string[];
  timeoutMs: number;
  maxAttempts: number;
  retry: RetryPolicy;
  filePaths: string[];
  metadata?: Record<string, string>;
  workspaceId: string;
  priority: number;
  requiredCapabilities?: RequiredCapabilities;
  /**
   * Names of env keys whose values must never reach the journal. Names
   * only — the value lives in `ActiveRun.liveEnv` for this process.
   * Optional so journals written before this field still hydrate.
   */
  secretEnvKeys?: string[];
}

interface WaitState {
  name: string;
  deadlineAtMs: number | null;
}

interface ActiveRun {
  runId: string;
  runKey: string;
  request: StoredRequest;
  journal: Journal;
  status: RunnerRunStatus;
  attempt: number;
  /** Attempt number to use on the next start (set by a retry record). */
  pendingAttempt: number | null;
  maxAttempts: number;
  checkpoint: unknown;
  checkpointSeq: number;
  nextEventSeq: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
  exitCode?: number;
  workspaceId: string;
  workspaceDir: string;
  ownsWorkspace: boolean;
  priority: number;
  wait: WaitState | null;
  waitTimer: (() => void) | null;
  pendingSignals: Map<string, AdapterWaitResult>;
  signalKeys: Set<string>;
  outboxDone: Map<string, unknown>;
  outboxIntents: Set<string>;
  retryTimer: (() => void) | null;
  retryDelayMs: number;
  nextAttemptAtMs: number | null;
  abort: AbortController | null;
  execution: Promise<void> | null;
  timedOut: boolean;
  cancelled: boolean;
  outputBytes: number;
  /**
   * Live env values for this process only. Secret values are never
   * journaled, so a restart needs `recover({ resolveRequest })`.
   */
  liveEnv: Record<string, string>;
}

function rank(tier: string): number {
  switch (tier) {
    case "sandbox":
      return 2;
    case "process":
      return 1;
    default:
      return 0;
  }
}

function networkSatisfies(actual: string, required: string): boolean {
  // Conservative: the descriptor must match exactly. "allow" is not a
  // guarantee of denial, and "deny" is not a policy that could allow.
  return actual === required;
}

export function checkRequiredCapabilities(
  caps: RunnerCapabilities,
  required: RequiredCapabilities | undefined,
): void {
  if (!required) return;
  if (required.isolationTier && rank(caps.isolationTier) < rank(required.isolationTier)) {
    throw new RunnerCapabilityError(
      `adapter ${caps.adapter} offers isolation "${caps.isolationTier}", required "${required.isolationTier}"`,
    );
  }
  if (required.network && !networkSatisfies(caps.network, required.network)) {
    throw new RunnerCapabilityError(
      `adapter ${caps.adapter} offers network "${caps.network}", required "${required.network}"`,
    );
  }
  if (required.snapshot && !caps.snapshot) {
    throw new RunnerCapabilityError(`adapter ${caps.adapter} does not support snapshots`);
  }
  if (required.secrets && !caps.secrets) {
    throw new RunnerCapabilityError(`adapter ${caps.adapter} does not support per-session secrets`);
  }
  if (required.platform && required.platform !== caps.platform) {
    throw new RunnerCapabilityError(
      `adapter ${caps.adapter} runs on "${caps.platform}", required "${required.platform}"`,
    );
  }
}

// ── Run event bus ─────────────────────────────────────────────────

type BusListener = (event: RunnerEvent | null) => void;

class RunEventBus {
  private readonly listeners = new Map<string, Set<BusListener>>();

  publish(event: RunnerEvent): void {
    const set = this.listeners.get(event.runId);
    if (!set) return;
    for (const listener of [...set]) listener(event);
  }

  subscribe(runId: string, listener: BusListener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(runId);
    };
  }

  end(runId: string): void {
    const set = this.listeners.get(runId);
    if (!set) return;
    for (const listener of [...set]) listener(null);
    this.listeners.delete(runId);
  }

  endAll(): void {
    for (const runId of [...this.listeners.keys()]) this.end(runId);
  }
}

const TERMINAL_STATUSES: ReadonlySet<RunnerRunStatus> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

function isTerminal(status: RunnerRunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

const EVENT_TYPE_BY_RECORD: Record<string, RunnerEventType | null> = {
  "run.submitted": "run.queued",
  "run.started": "run.started",
  "run.checkpoint": "run.checkpoint",
  "run.waiting": "run.waiting",
  "run.signal": "run.signal",
  "run.retrying": "run.retrying",
  "run.succeeded": "run.succeeded",
  "run.failed": "run.failed",
  "run.cancelled": "run.cancelled",
  "run.outbox_intent": null,
  "run.outbox_done": null,
};

const EVENT_DATA_FIELDS: Record<string, readonly string[]> = {
  "run.started": ["attempt"],
  "run.checkpoint": ["checkpointSeq", "bytes"],
  "run.waiting": ["name", "deadlineAt"],
  "run.signal": ["name", "signalKey", "timedOut"],
  "run.retrying": ["attempt", "nextAttempt", "nextAttemptAt", "errorClass"],
  "run.succeeded": ["exitCode"],
  "run.failed": ["error", "errorClass"],
  "run.cancelled": ["reason"],
};

function pick(data: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (data[key] !== undefined) out[key] = data[key];
  }
  return out;
}

function eventFromRecord(record: JournalRecord, runKey: string): RunnerEvent | null {
  const type = EVENT_TYPE_BY_RECORD[record.type];
  if (!type) return null;
  const fields = EVENT_DATA_FIELDS[record.type] ?? [];
  return {
    runId: String(record.data.runId ?? ""),
    runKey,
    seq: record.eventSeq,
    type,
    at: record.at,
    attempt: record.attempt,
    ...(fields.length > 0 ? { data: pick(record.data, fields) } : {}),
  };
}

// ── Secret handling ───────────────────────────────────────────────

const SECRET_KEY_PATTERN = /(secret|token|password|passwd|api[_-]?key|credential|private[_-]?key)/i;

function isSecretEnvKey(key: string, explicit: ReadonlySet<string>): boolean {
  return explicit.has(key) || SECRET_KEY_PATTERN.test(key);
}

function redactString(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function redactDeep(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, secrets));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDeep(entry, secrets);
    }
    return out;
  }
  return value;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

// ── Durable runner ────────────────────────────────────────────────

export class DurableRunner implements Runner {
  private readonly store: JournalStore;
  private readonly adapter: RunnerAdapter;
  private readonly workspaceRoot: string;
  private readonly allowedWorktreeRoots: string[];
  private readonly clock: () => Date;
  private readonly timers: RunnerTimer;
  private readonly maxConcurrent: number;
  private readonly maxPerWorkspace: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly retryDefaults: RetryPolicy;
  private readonly cleanupWorkspaces: boolean;
  private readonly secretEnvKeys: Set<string>;
  private readonly idForRunKey: (runKey: string) => string;
  private readonly checkpointMaxBytes: number;
  private readonly checkpointMaxSeq: number;
  private readonly outputMaxBytes: number;
  private readonly runs = new Map<string, ActiveRun>();
  private readonly byRunKey = new Map<string, string>();
  private readonly bus = new RunEventBus();
  /** Bounded recent-event ring per run so late stream subscribers still see output. */
  private readonly recentEvents = new Map<string, RunnerEvent[]>();
  private static readonly RECENT_EVENT_CAP = 512;
  private readonly resolveRequests = new Map<string, (runKey: string) => RunnerSubmitRequest | undefined>();
  /** In-flight submits by run id: concurrent duplicate keys share one run. */
  private readonly submitting = new Map<string, Promise<RunnerSubmitResult>>();
  private closed = false;
  private pumping = false;

  constructor(opts: DurableRunnerOptions) {
    this.store = opts.store;
    this.adapter = opts.adapter;
    this.workspaceRoot = opts.workspaceRoot ?? join(tmpdir(), "dirgha-runner");
    this.allowedWorktreeRoots = opts.allowedWorktreeRoots ?? [];
    this.clock = opts.clock ?? (() => new Date());
    this.timers = opts.timers ?? systemTimer;
    this.maxConcurrent = opts.maxConcurrent ?? 4;
    this.maxPerWorkspace = opts.maxPerWorkspace ?? 0;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxAttempts = opts.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryDefaults = {
      ...DEFAULT_RETRY,
      maxAttempts: this.defaultMaxAttempts,
      ...opts.retry,
    };
    this.cleanupWorkspaces = opts.cleanupWorkspaces ?? false;
    this.secretEnvKeys = new Set(opts.secretEnvKeys ?? []);
    this.idForRunKey = opts.idForRunKey ?? defaultRunIdForKey;
    this.checkpointMaxBytes = opts.checkpointMaxBytes ?? DEFAULT_CHECKPOINT_MAX_BYTES;
    this.checkpointMaxSeq = opts.checkpointMaxSeq ?? DEFAULT_CHECKPOINT_MAX_SEQ;
    this.outputMaxBytes = opts.outputMaxBytesPerRun ?? DEFAULT_OUTPUT_MAX_BYTES;
  }

  capabilities(): RunnerCapabilities {
    const adapterCaps = this.adapter.capabilities();
    return {
      ...adapterCaps,
      durable: true,
      streaming: true,
      cancel: true,
    };
  }

  private now(): Date {
    return this.clock();
  }

  private nowMs(): number {
    return this.clock().getTime();
  }

  // ── Submit ─────────────────────────────────────────────────────

  async submit(req: RunnerSubmitRequest): Promise<RunnerSubmitResult> {
    this.assertOpen();
    validateSubmitRequest(req);
    checkRequiredCapabilities(this.capabilities(), req.requiredCapabilities);

    const runId = this.idForRunKey(req.runKey);
    const inflight = this.submitting.get(runId);
    if (inflight) {
      const result = await inflight;
      return { ...result, deduped: true };
    }
    const promise = this.submitNew(runId, req).finally(() => {
      this.submitting.delete(runId);
    });
    this.submitting.set(runId, promise);
    return promise;
  }

  private async submitNew(
    runId: string,
    req: RunnerSubmitRequest,
  ): Promise<RunnerSubmitResult> {
    const existing = this.runs.get(runId);
    if (existing) {
      return { runId, runKey: existing.runKey, deduped: true, status: existing.status };
    }

    const loaded = await this.loadRun(runId);
    if (loaded) {
      if (loaded.runKey !== req.runKey) {
        throw new RunnerJournalError(
          `run id collision for key "${req.runKey}" (journal belongs to "${loaded.runKey}")`,
        );
      }
      return { runId, runKey: loaded.runKey, deduped: true, status: loaded.status };
    }

    const workspaceId = req.workspaceId ?? "default";
    const retry = this.effectiveRetry(req);
    const timeoutMs = positive(req.timeoutMs, this.defaultTimeoutMs);
    const secretKeys = this.effectiveSecretKeys(req);
    const secrets = this.secretValues(req.env ?? {}, secretKeys);
    const stored: StoredRequest = {
      runKey: req.runKey,
      command: req.command.map((part) => redactString(part, secrets)),
      ...(req.cwd ? { cwd: redactString(req.cwd, secrets) } : {}),
      ...(req.worktree ? { worktree: redactString(req.worktree, secrets) } : {}),
      env: this.sanitizeEnv(req.env ?? {}, secretKeys),
      redactedEnvKeys: Object.keys(req.env ?? {}).filter((key) =>
        isSecretEnvKey(key, secretKeys),
      ),
      ...(req.secretEnvKeys && req.secretEnvKeys.length > 0
        ? { secretEnvKeys: [...req.secretEnvKeys] }
        : {}),
      timeoutMs,
      maxAttempts: retry.maxAttempts,
      retry,
      filePaths: (req.files ?? []).map((file) => file.path),
      ...(req.metadata
        ? {
            metadata: Object.fromEntries(
              Object.entries(req.metadata).map(([key, value]) => [
                key,
                redactString(value, secrets),
              ]),
            ),
          }
        : {}),
      workspaceId,
      priority: req.priority ?? 0,
      ...(req.requiredCapabilities
        ? { requiredCapabilities: req.requiredCapabilities }
        : {}),
    };

    // Resolve the workspace before persisting anything: a bad path must
    // not create a half-submitted run.
    const materialized = await this.prepareWorkspace(runId, req);
    let journal: Journal;
    try {
      journal = await this.createJournal(runId);
      await journal.append({
        type: "run.submitted",
        attempt: 0,
        at: this.now().toISOString(),
        data: { runId, request: stored },
      });
    } catch (err) {
      if (materialized.ownsWorkspace) removeRunWorkspace(materialized.dir);
      throw err;
    }

    const run = this.hydrate(runId, journal, {
      request: stored,
      workspaceDir: materialized.dir,
      ownsWorkspace: materialized.ownsWorkspace,
    });
    run.liveEnv = { ...(req.env ?? {}) };
    this.register(run);
    this.publish(run, this.eventFor(run, journal.last!));
    this.pump();
    return { runId, runKey: run.runKey, deduped: false, status: run.status };
  }

  private effectiveRetry(req: RunnerSubmitRequest): RetryPolicy {
    const maxAttempts = positive(
      req.maxAttempts ?? req.retry?.maxAttempts,
      this.retryDefaults.maxAttempts,
    );
    return {
      maxAttempts,
      baseDelayMs: nonNegative(req.retry?.baseDelayMs, this.retryDefaults.baseDelayMs),
      maxDelayMs: nonNegative(req.retry?.maxDelayMs, this.retryDefaults.maxDelayMs),
    };
  }

  /** Union of the broker-supplied names and the key-name heuristic. */
  private effectiveSecretKeys(req: RunnerSubmitRequest): Set<string> {
    const keys = new Set(this.secretEnvKeys);
    for (const name of req.secretEnvKeys ?? []) keys.add(name);
    return keys;
  }

  private secretValues(env: Record<string, string>, keys: ReadonlySet<string>): string[] {
    return Object.entries(env)
      .filter(([key]) => isSecretEnvKey(key, keys))
      .map(([, value]) => value)
      .filter((value) => value.length > 0);
  }

  private sanitizeEnv(
    env: Record<string, string>,
    keys: ReadonlySet<string>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      out[key] = isSecretEnvKey(key, keys) ? "[redacted]" : value;
    }
    return out;
  }

  private async prepareWorkspace(
    runId: string,
    req: RunnerSubmitRequest,
  ): Promise<{ dir: string; ownsWorkspace: boolean }> {
    if (req.worktree) {
      const dir = resolveWorktree({
        allowedRoots: [this.workspaceRoot, ...this.allowedWorktreeRoots],
        worktree: req.worktree,
      });
      if (req.files && req.files.length > 0) materializeFiles(dir, req.files);
      return { dir, ownsWorkspace: false };
    }
    if (req.cwd) {
      const dir = resolve(req.cwd);
      if (!existsSync(dir)) {
        throw new MaterializeError(`cwd does not exist: ${req.cwd}`);
      }
      if (req.files && req.files.length > 0) materializeFiles(dir, req.files);
      return { dir, ownsWorkspace: false };
    }
    const dir = createRunWorkspace(this.workspaceRoot, runId);
    if (req.files && req.files.length > 0) materializeFiles(dir, req.files);
    return { dir, ownsWorkspace: true };
  }

  private async createJournal(runId: string): Promise<Journal> {
    const existing = await Journal.load(runId, this.store);
    if (existing) {
      throw new RunnerJournalError(`run ${runId} already has a journal`);
    }
    // A journal materializes on first append; build an empty one around
    // the store without a placeholder record.
    return emptyJournal(runId, this.store);
  }

  private async loadRun(runId: string): Promise<ActiveRun | null> {
    const journal = await Journal.load(runId, this.store);
    if (!journal) return null;
    const run = this.hydrate(runId, journal, null);
    this.register(run);
    // Do not start work implicitly: recovery is explicit (`recover`).
    return run;
  }

  // ── Replay / hydration ─────────────────────────────────────────

  private hydrate(
    runId: string,
    journal: Journal,
    opts: {
      request?: StoredRequest;
      workspaceDir?: string;
      ownsWorkspace?: boolean;
    } | null,
  ): ActiveRun {
    let request = opts?.request;
    let status: RunnerRunStatus = "queued";
    let attempt = 0;
    let pendingAttempt: number | null = null;
    let maxAttempts = this.defaultMaxAttempts;
    let checkpoint: unknown;
    let checkpointSeq = 0;
    let createdAt = "";
    let updatedAt = "";
    let error: string | undefined;
    let exitCode: number | undefined;
    let wait: WaitState | null = null;
    let nextAttemptAtMs: number | null = null;
    let retryDelayMs = 0;
    const pendingSignals = new Map<string, AdapterWaitResult>();
    const signalKeys = new Set<string>();
    const outboxDone = new Map<string, unknown>();
    const outboxIntents = new Set<string>();

    for (const record of journal.all) {
      updatedAt = record.at;
      switch (record.type) {
        case "run.submitted": {
          request = record.data.request as StoredRequest;
          createdAt = record.at;
          status = "queued";
          maxAttempts = request.maxAttempts;
          break;
        }
        case "run.started": {
          status = "running";
          attempt = Number(record.data.attempt ?? attempt + 1);
          pendingAttempt = null;
          nextAttemptAtMs = null;
          break;
        }
        case "run.checkpoint": {
          checkpoint = record.data.state;
          checkpointSeq = Number(record.data.checkpointSeq ?? checkpointSeq);
          break;
        }
        case "run.waiting": {
          status = "waiting";
          wait = {
            name: String(record.data.name ?? ""),
            deadlineAtMs:
              typeof record.data.deadlineAt === "string"
                ? Date.parse(record.data.deadlineAt)
                : null,
          };
          break;
        }
        case "run.signal": {
          const name = String(record.data.name ?? "");
          const signalKey = record.data.signalKey;
          if (typeof signalKey === "string") signalKeys.add(signalKey);
          pendingSignals.set(
            name,
            record.data.timedOut === true
              ? { name, timedOut: true }
              : { name, payload: record.data.payload },
          );
          wait = null;
          status = "running";
          break;
        }
        case "run.retrying": {
          status = "queued";
          pendingAttempt = Number(record.data.nextAttempt ?? attempt + 1);
          nextAttemptAtMs =
            typeof record.data.nextAttemptAt === "string"
              ? Date.parse(record.data.nextAttemptAt)
              : null;
          retryDelayMs = Number(record.data.delayMs ?? 0);
          error = typeof record.data.error === "string" ? record.data.error : error;
          break;
        }
        case "run.outbox_intent": {
          outboxIntents.add(String(record.data.key ?? ""));
          break;
        }
        case "run.outbox_done": {
          const key = String(record.data.key ?? "");
          outboxDone.set(key, record.data.result);
          outboxIntents.delete(key);
          break;
        }
        case "run.succeeded": {
          status = "succeeded";
          exitCode = typeof record.data.exitCode === "number" ? record.data.exitCode : 0;
          break;
        }
        case "run.failed": {
          status = "failed";
          error = typeof record.data.error === "string" ? record.data.error : "run failed";
          exitCode = typeof record.data.exitCode === "number" ? record.data.exitCode : undefined;
          break;
        }
        case "run.cancelled": {
          status = "cancelled";
          break;
        }
        default:
          // Unknown record types are preserved and ignored: forward
          // compatibility without rewriting history.
          break;
      }
    }

    if (!request) {
      throw new RunnerJournalError(`journal for ${runId} has no run.submitted record`);
    }
    createdAt = createdAt || journal.all[0]?.at || this.now().toISOString();
    updatedAt = updatedAt || journal.last?.at || createdAt;
    const workspaceDir =
      opts?.workspaceDir ??
      request.worktree ??
      request.cwd ??
      join(this.workspaceRoot, runId);
    return {
      runId,
      runKey: request.runKey,
      request,
      journal,
      status,
      attempt,
      pendingAttempt,
      maxAttempts,
      checkpoint,
      checkpointSeq,
      nextEventSeq: journal.lastEventSeq + 1,
      createdAt,
      updatedAt,
      ...(error !== undefined ? { error } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      workspaceId: request.workspaceId,
      workspaceDir,
      ownsWorkspace: opts?.ownsWorkspace ?? false,
      priority: request.priority,
      wait,
      waitTimer: null,
      pendingSignals,
      signalKeys,
      outboxDone,
      outboxIntents,
      retryTimer: null,
      retryDelayMs,
      nextAttemptAtMs,
      abort: null,
      execution: null,
      timedOut: false,
      cancelled: status === "cancelled",
      outputBytes: 0,
      liveEnv: {},
    };
  }

  private register(run: ActiveRun): void {
    this.runs.set(run.runId, run);
    this.byRunKey.set(run.runKey, run.runId);
  }

  // ── Recovery ──────────────────────────────────────────────────

  /**
   * Rehydrate every run in the store. Terminal runs are left alone,
   * waiting runs re-arm their deadline without consuming an attempt,
   * everything else resumes from its last durable record/checkpoint.
   */
  async recover(opts: RecoverOptions = {}): Promise<RecoveryReport> {
    this.assertOpen();
    if (opts.resolveRequest) {
      for (const runId of this.runs.keys()) this.resolveRequests.set(runId, opts.resolveRequest);
    }
    const report: RecoveryReport = {
      scanned: 0,
      resumed: 0,
      waiting: 0,
      terminal: 0,
      errors: [],
    };
    for (const runId of await this.store.list()) {
      report.scanned += 1;
      try {
        const existing = this.runs.get(runId);
        const run = existing ?? (await this.loadRun(runId));
        if (!run) continue;
        run.ownsWorkspace =
          !run.request.cwd &&
          !run.request.worktree &&
          run.workspaceDir === join(this.workspaceRoot, runId);
        if (isTerminal(run.status)) {
          report.terminal += 1;
          this.runs.delete(runId);
          this.byRunKey.delete(run.runKey);
          continue;
        }
        const fresh = opts.resolveRequest?.(run.runKey);
        if (fresh?.env) run.liveEnv = { ...run.liveEnv, ...fresh.env };
        if (run.status === "waiting") {
          report.waiting += 1;
          this.armWaitDeadline(run);
          continue;
        }
        report.resumed += 1;
        // A run stopped mid-execution (last record started/checkpoint) or
        // queued for a retry is re-queued: executeRun resumes from the last
        // durable checkpoint without incrementing the attempt.
        run.status = "queued";
        if (run.nextAttemptAtMs !== null) {
          this.armRetry(run);
        } else {
          this.pump();
        }
      } catch (err) {
        report.errors.push({
          runId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return report;
  }

  // ── Status / stream ──────────────────────────────────────────

  async status(runId: string): Promise<RunnerRunInfo | null> {
    const active = this.runs.get(runId);
    if (active) return this.info(active);
    const journal = await Journal.load(runId, this.store);
    if (!journal) return null;
    const run = this.hydrate(runId, journal, null);
    return this.info(run);
  }

  private info(run: ActiveRun): RunnerRunInfo {
    return {
      runId: run.runId,
      runKey: run.runKey,
      status: run.status,
      attempt: run.attempt,
      maxAttempts: run.maxAttempts,
      checkpointSeq: run.checkpointSeq,
      checkpoint: run.checkpoint,
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      workspaceId: run.workspaceId,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  /**
   * At-least-once event stream. Replays persisted events after `fromSeq`
   * and then follows live events. A reconnect can repeat events; use
   * `dedupeRunnerEvents`.
   */
  async *stream(runId: string, opts: RunnerStreamOptions = {}): AsyncIterable<RunnerEvent> {
    const fromSeq = opts.fromSeq ?? 0;
    const queue: RunnerEvent[] = [];
    let ended = false;
    let wake: (() => void) | null = null;
    const signal = opts.signal;
    const onAbort = (): void => {
      ended = true;
      wake?.();
    };
    if (signal?.aborted) return;
    signal?.addEventListener("abort", onAbort, { once: true });
    // Subscribe before replay so nothing emitted in between is lost.
    const unsubscribe = this.bus.subscribe(runId, (event) => {
      if (event === null) {
        ended = true;
      } else {
        queue.push(event);
      }
      wake?.();
    });
    try {
      const active = this.runs.get(runId);
      const journal = active?.journal ?? (await Journal.load(runId, this.store));
      if (!journal) return;
      const runKey = active?.runKey ?? runKeyOfJournal(journal);
      let last = fromSeq;
      const persisted: RunnerEvent[] = [];
      for (const record of journal.all) {
        const event = eventFromRecord(record, runKey);
        if (event) persisted.push(event);
      }
      const ring = this.recentEvents.get(runId) ?? [];
      const merged = [...persisted, ...ring]
        .filter((event) => event.seq > fromSeq)
        .sort((a, b) => a.seq - b.seq);
      for (const event of merged) {
        if (event.seq <= last) continue;
        last = event.seq;
        yield event;
      }
      const terminal = active ? isTerminal(active.status) : this.isJournalTerminal(journal);
      if (terminal || ended) return;
      while (true) {
        const next = queue.shift();
        if (next) {
          if (next.seq > last) {
            last = next.seq;
            yield next;
          }
          continue;
        }
        if (ended || this.closed) break;
        await new Promise<void>((resolveWake) => {
          wake = resolveWake;
          // Re-check after installing the waker to avoid a lost wakeup.
          if (queue.length > 0 || ended || this.closed) resolveWake();
        });
        wake = null;
      }
    } finally {
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private isJournalTerminal(journal: Journal): boolean {
    const last = journal.last;
    return (
      last?.type === "run.succeeded" ||
      last?.type === "run.failed" ||
      last?.type === "run.cancelled"
    );
  }

  // ── Cancel / signal / remove ─────────────────────────────────

  async cancel(runId: string, reason = "cancelled by caller"): Promise<RunnerCancelResult> {
    this.assertOpen();
    const run = this.runs.get(runId) ?? (await this.loadRun(runId));
    if (!run) return { cancelled: false, status: "failed" };
    if (isTerminal(run.status)) {
      return { cancelled: false, status: run.status };
    }
    run.cancelled = true;
    this.clearTimers(run);
    if (run.wait) {
      run.wait = null;
      run.pendingSignals.clear();
    }
    run.abort?.abort(new RunnerCancelError());
    await this.append(run, {
      type: "run.cancelled",
      attempt: run.attempt,
      data: { reason },
    });
    this.finish(run, "cancelled");
    return { cancelled: true, status: run.status };
  }

  /**
   * Deliver a signal to a waiting run. Duplicate signal keys are
   * rejected; the first accepted signal re-schedules the run from its
   * checkpoint without consuming an attempt.
   */
  async signal(
    runId: string,
    name: string,
    payload?: unknown,
    opts: RunnerSignalOptions = {},
  ): Promise<RunnerSignalResult> {
    this.assertOpen();
    const run = this.runs.get(runId) ?? (await this.loadRun(runId));
    if (!run) return { accepted: false, reason: "run not found" };
    if (opts.signalKey && run.signalKeys.has(opts.signalKey)) {
      return { accepted: false, duplicate: true, reason: "duplicate signal key" };
    }
    if (run.status !== "waiting" || !run.wait) {
      return { accepted: false, reason: `run is ${run.status}, not waiting` };
    }
    const waitName = run.wait.name;
    if (name !== waitName) {
      return { accepted: false, reason: `run is waiting for "${waitName}", not "${name}"` };
    }
    if (opts.signalKey) run.signalKeys.add(opts.signalKey);
    const result: AdapterWaitResult = { name, payload };
    run.pendingSignals.set(name, result);
    if (run.waitTimer) {
      run.waitTimer();
      run.waitTimer = null;
    }
    await this.append(run, {
      type: "run.signal",
      attempt: run.attempt,
      data: {
        name,
        payload: redactDeep(payload, this.secretValuesForRun(run)),
        ...(opts.signalKey ? { signalKey: opts.signalKey } : {}),
      },
    });
    run.wait = null;
    // Re-queue (not "running"): pump() only starts queued runs.
    run.status = "queued";
    this.pump();
    return { accepted: true };
  }

  /** Remove a terminal run's journal and workspace. */
  async remove(runId: string): Promise<boolean> {
    const run = this.runs.get(runId);
    if (run && !isTerminal(run.status)) return false;
    if (!run) {
      const journal = await Journal.load(runId, this.store);
      if (!journal || !this.isJournalTerminal(journal)) return false;
    }
    this.runs.delete(runId);
    if (run) this.byRunKey.delete(run.runKey);
    await this.store.remove(runId);
    if (run?.ownsWorkspace) removeRunWorkspace(run.workspaceDir);
    this.recentEvents.delete(runId);
    this.bus.end(runId);
    return true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const run of this.runs.values()) {
      this.clearTimers(run);
      run.abort?.abort(new RunnerCancelError("runner closed"));
    }
    this.bus.endAll();
  }

  private clearTimers(run: ActiveRun): void {
    if (run.retryTimer) {
      run.retryTimer();
      run.retryTimer = null;
    }
    if (run.waitTimer) {
      run.waitTimer();
      run.waitTimer = null;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("runner is closed");
  }

  // ── Scheduling ───────────────────────────────────────────────

  private pump(): void {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    try {
      const running = [...this.runs.values()].filter((run) => run.execution !== null);
      let slots = Math.max(0, this.maxConcurrent - running.length);
      if (slots === 0) return;
      const workspaceCounts = new Map<string, number>();
      for (const run of running) {
        workspaceCounts.set(run.workspaceId, (workspaceCounts.get(run.workspaceId) ?? 0) + 1);
      }
      const ready = [...this.runs.values()]
        .filter(
          (run) =>
            run.execution === null &&
            run.status === "queued" &&
            (run.nextAttemptAtMs === null || run.nextAttemptAtMs <= this.nowMs()),
        )
        .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
      for (const run of ready) {
        if (slots <= 0) break;
        if (this.maxPerWorkspace > 0) {
          const used = workspaceCounts.get(run.workspaceId) ?? 0;
          if (used >= this.maxPerWorkspace) continue;
          workspaceCounts.set(run.workspaceId, used + 1);
        }
        slots -= 1;
        run.execution = this.executeRun(run)
          .catch(() => {
            // A crash (store failure) leaves the journal at its last durable
            // record; recovery resumes from there. Swallow here so the
            // scheduler promise never becomes an unhandled rejection.
          })
          .finally(() => {
            run.execution = null;
            this.pump();
          });
      }
    } finally {
      this.pumping = false;
    }
  }

  private armRetry(run: ActiveRun): void {
    if (this.closed || run.retryTimer) return;
    const delay = run.retryDelayMs > 0 ? run.retryDelayMs : this.retryDefaults.baseDelayMs;
    const remaining = remainingDelay(run.nextAttemptAtMs ?? this.nowMs(), this.nowMs(), delay);
    run.retryTimer = this.timers.schedule(remaining, () => {
      run.retryTimer = null;
      run.nextAttemptAtMs = null;
      this.pump();
    });
  }

  private armWaitDeadline(run: ActiveRun): void {
    if (this.closed || !run.wait || run.wait.deadlineAtMs === null || run.waitTimer) return;
    const remaining = Math.max(0, run.wait.deadlineAtMs - this.nowMs());
    run.waitTimer = this.timers.schedule(remaining, () => {
      run.waitTimer = null;
      void this.expireWait(run);
    });
  }

  private async expireWait(run: ActiveRun): Promise<void> {
    if (this.closed || run.status !== "waiting" || !run.wait) return;
    const name = run.wait.name;
    run.pendingSignals.set(name, { name, timedOut: true });
    await this.append(run, {
      type: "run.signal",
      attempt: run.attempt,
      data: { name, timedOut: true },
    });
    run.wait = null;
    run.status = "queued";
    this.pump();
  }

  // ── Execution ───────────────────────────────────────────────

  private async executeRun(run: ActiveRun): Promise<void> {
    if (this.closed || isTerminal(run.status) || run.cancelled) return;
    const attempt = run.pendingAttempt ?? (run.attempt > 0 ? run.attempt : 1);
    run.pendingAttempt = null;
    run.attempt = attempt;
    run.nextAttemptAtMs = null;
    run.timedOut = false;

    const started = await this.append(run, {
      type: "run.started",
      attempt,
      data: { attempt },
    });
    if (this.closed) return;
    run.status = "running";

    const abort = new AbortController();
    run.abort = abort;
    let timeoutTimer: (() => void) | null = null;
    let timeoutReject: ((err: Error) => void) | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutReject = reject;
    });
    timeoutPromise.catch(() => undefined);

    const env = this.effectiveEnv(run);
    if (env === null) {
      await this.failRun(run, "missing secret environment on resume and no resolver supplied", {
        retryable: false,
      });
      return;
    }

    if (run.request.timeoutMs > 0) {
      timeoutTimer = this.timers.schedule(run.request.timeoutMs, () => {
        run.timedOut = true;
        abort.abort(new Error("run timeout"));
        timeoutReject?.(new Error(`run timed out after ${run.request.timeoutMs} ms`));
      });
    }

    const ctx = this.buildContext(run, abort.signal);
    const job: AdapterJob = {
      runId: run.runId,
      runKey: run.runKey,
      attempt,
      command: [...run.request.command],
      cwd: run.workspaceDir,
      env,
      timeoutMs: run.request.timeoutMs,
      checkpoint: run.checkpoint,
      writablePaths: [run.workspaceDir],
      readOnlyPaths: [],
      networkAllowed: this.adapter.capabilities().network !== "deny",
      ...(run.request.metadata ? { metadata: run.request.metadata } : {}),
    };

    let result: AdapterResult | null = null;
    let failure: Error | null = null;
    try {
      result = await Promise.race([
        this.adapter.execute(job, ctx),
        timeoutPromise,
      ]);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    } finally {
      timeoutTimer?.();
      run.abort = null;
    }
    void started;

    if (this.closed) return;
    if (run.cancelled) {
      // cancel() already journaled the terminal state.
      return;
    }

    if (failure && failure.name === "RunSuspended") {
      // waitForSignal unwound the adapter; the wait record is durable and
      // the attempt is untouched.
      return;
    }

    if (result && result.exitCode === 0) {
      await this.append(run, {
        type: "run.succeeded",
        attempt,
        data: { exitCode: 0 },
      });
      run.exitCode = 0;
      this.finish(run, "succeeded");
      return;
    }

    const message = failure
      ? failure.message
      : result?.timedOut
        ? `run timed out after ${run.request.timeoutMs} ms`
        : `adapter exited with code ${result?.exitCode ?? -1}`;
    await this.failRun(run, message, {
      retryable: !run.timedOut,
      exitCode: result?.exitCode,
      errorClass: run.timedOut ? "timeout" : failure ? failure.name : "executor_exit",
    });
  }

  private effectiveEnv(run: ActiveRun): Record<string, string> | null {
    const env: Record<string, string> = {};
    let missing = false;
    for (const [key, value] of Object.entries(run.request.env)) {
      if (value === "[redacted]") {
        const live = run.liveEnv[key];
        if (live !== undefined) {
          env[key] = live;
          continue;
        }
        missing = true;
        continue;
      }
      env[key] = value;
    }
    if (missing) {
      const resolver = this.resolveRequests.get(run.runId);
      const fresh = resolver?.(run.runKey)?.env;
      if (!fresh) return null;
      for (const key of run.request.redactedEnvKeys) {
        if (fresh[key] === undefined) return null;
        env[key] = fresh[key];
      }
    }
    return env;
  }

  private buildContext(run: ActiveRun, signal: AbortSignal): AdapterContext {
    return {
      signal,
      onOutput: (chunk) => this.emitOutput(run, chunk.stream, chunk.text),
      checkpoint: async (state) => {
        const seq = run.checkpointSeq + 1;
        if (seq > this.checkpointMaxSeq) {
          throw new RunnerCheckpointError(
            `checkpoint seq ${seq} exceeds the maximum ${this.checkpointMaxSeq}`,
          );
        }
        const bytes = jsonBytes(state);
        if (bytes > this.checkpointMaxBytes) {
          throw new RunnerCheckpointError(
            `checkpoint is ${bytes} bytes, above the ${this.checkpointMaxBytes}-byte cap`,
          );
        }
        const redacted = redactDeep(state, this.secretValuesForRun(run));
        await this.append(run, {
          type: "run.checkpoint",
          attempt: run.attempt,
          data: { checkpointSeq: seq, bytes, state: redacted },
        });
        run.checkpoint = redacted;
        run.checkpointSeq = seq;
      },
      waitForSignal: async (name, waitOpts: AdapterWaitOptions = {}) => {
        const buffered = run.pendingSignals.get(name);
        if (buffered) {
          run.pendingSignals.delete(name);
          return buffered;
        }
        if (waitOpts.timeoutMs !== undefined && waitOpts.timeoutMs <= 0) {
          return { name, timedOut: true };
        }
        const deadlineAtMs =
          waitOpts.timeoutMs !== undefined ? this.nowMs() + waitOpts.timeoutMs : null;
        await this.append(run, {
          type: "run.waiting",
          attempt: run.attempt,
          data: { name, deadlineAt: deadlineAtMs === null ? null : new Date(deadlineAtMs).toISOString() },
        });
        run.status = "waiting";
        run.wait = { name, deadlineAtMs };
        this.armWaitDeadline(run);
        throw new RunSuspended(name);
      },
      outbox: async <T,>(key: string, effect: () => Promise<T>): Promise<T> => {
        if (run.outboxDone.has(key)) return run.outboxDone.get(key) as T;
        if (!run.outboxIntents.has(key)) {
          await this.append(run, {
            type: "run.outbox_intent",
            attempt: run.attempt,
            data: { key },
          });
          run.outboxIntents.add(key);
        }
        const value = await effect();
        const redacted = redactDeep(value, this.secretValuesForRun(run));
        if (jsonBytes(redacted) > this.checkpointMaxBytes) {
          throw new RunnerCheckpointError(
            `outbox result for "${key}" exceeds the ${this.checkpointMaxBytes}-byte cap`,
          );
        }
        await this.append(run, {
          type: "run.outbox_done",
          attempt: run.attempt,
          data: { key, result: redacted },
        });
        run.outboxDone.set(key, redacted);
        run.outboxIntents.delete(key);
        return redacted as T;
      },
    };
  }

  private secretValuesForRun(run: ActiveRun): string[] {
    const resolver = this.resolveRequests.get(run.runId);
    const fresh = resolver?.(run.runKey)?.env ?? run.liveEnv;
    const values = Object.entries(fresh)
      .filter(([key]) => run.request.redactedEnvKeys.includes(key))
      .map(([, value]) => value);
    return values.filter((value) => value.length > 0);
  }

  private emitOutput(run: ActiveRun, stream: "stdout" | "stderr", text: string): void {
    if (this.closed || text.length === 0) return;
    if (run.outputBytes >= this.outputMaxBytes) return;
    const remaining = this.outputMaxBytes - run.outputBytes;
    const slice = text.length <= remaining ? text : text.slice(0, remaining);
    run.outputBytes += slice.length;
    const event: RunnerEvent = {
      runId: run.runId,
      runKey: run.runKey,
      seq: run.nextEventSeq++,
      type: "run.output",
      at: this.now().toISOString(),
      attempt: run.attempt,
      data: { stream, text: slice, truncated: slice.length < text.length },
    };
    this.publish(run, event);
  }

  private async failRun(
    run: ActiveRun,
    message: string,
    opts: { retryable: boolean; exitCode?: number; errorClass?: string },
  ): Promise<void> {
    const canRetry = opts.retryable && run.attempt < run.maxAttempts;
    if (!canRetry) {
      await this.append(run, {
        type: "run.failed",
        attempt: run.attempt,
        data: {
          error: message,
          errorClass: opts.errorClass ?? "executor",
          ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
        },
      });
      run.error = message;
      if (opts.exitCode !== undefined) run.exitCode = opts.exitCode;
      this.finish(run, "failed");
      return;
    }
    const delayMs = Math.min(
      run.request.retry.maxDelayMs,
      run.request.retry.baseDelayMs * 2 ** (run.attempt - 1),
    );
    const nextAttemptAt = new Date(this.nowMs() + delayMs).toISOString();
    await this.append(run, {
      type: "run.retrying",
      attempt: run.attempt,
      data: {
        attempt: run.attempt,
        nextAttempt: run.attempt + 1,
        nextAttemptAt,
        delayMs,
        error: message,
        errorClass: opts.errorClass ?? "executor",
      },
    });
    run.error = message;
    run.status = "queued";
    run.pendingAttempt = run.attempt + 1;
    run.nextAttemptAtMs = Date.parse(nextAttemptAt);
    run.retryDelayMs = delayMs;
    this.armRetry(run);
  }

  private finish(run: ActiveRun, status: RunnerRunStatus): void {
    run.status = status;
    this.clearTimers(run);
    run.wait = null;
    this.bus.end(run.runId);
    if (this.cleanupWorkspaces && run.ownsWorkspace) {
      removeRunWorkspace(run.workspaceDir);
    }
  }

  // ── Journal append / events ─────────────────────────────────

  private async append(
    run: ActiveRun,
    input: {
      type: string;
      attempt?: number;
      data?: Record<string, unknown>;
    },
  ): Promise<JournalRecord> {
    if (this.closed) throw new Error("runner is closed");
    const eventSeq = run.nextEventSeq;
    const record = await run.journal.append({
      type: input.type,
      attempt: input.attempt,
      at: this.now().toISOString(),
      eventSeq,
      data: { runId: run.runId, ...input.data },
    });
    run.nextEventSeq = record.eventSeq + 1;
    run.updatedAt = record.at;
    const event = eventFromRecord(record, run.runKey);
    if (event) this.publish(run, event);
    return record;
  }

  private publish(run: ActiveRun, event: RunnerEvent): void {
    const ring = this.recentEvents.get(run.runId) ?? [];
    ring.push(event);
    const overflow = ring.length - DurableRunner.RECENT_EVENT_CAP;
    if (overflow > 0) ring.splice(0, overflow);
    this.recentEvents.set(run.runId, ring);
    this.bus.publish(event);
  }

  private eventFor(run: ActiveRun, record: JournalRecord): RunnerEvent {
    const event = eventFromRecord(record, run.runKey);
    if (!event) {
      // Submitted runs always map; this is only a defensive fallback.
      return {
        runId: run.runId,
        runKey: run.runKey,
        seq: record.eventSeq,
        type: "run.queued",
        at: record.at,
        attempt: record.attempt,
      };
    }
    return event;
  }
}

// ── Helpers ────────────────────────────────────────────────────────

class RunSuspended extends Error {
  constructor(name: string) {
    super(`run suspended waiting for signal "${name}"`);
    this.name = "RunSuspended";
  }
}

function emptyJournal(runId: string, store: JournalStore): Journal {
  return Journal.empty(runId, store);
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/**
 * Remaining retry delay. Capped at the intended delay so a clock that jumped
 * backwards cannot stretch a retry beyond its policy.
 */
export function remainingDelay(
  nextAttemptAtMs: number,
  nowMs: number,
  delayMs: number,
): number {
  const remaining = nextAttemptAtMs - nowMs;
  if (remaining <= 0) return 0; // missed timer: catch up immediately
  return Math.min(delayMs, remaining);
}

export function defaultRunIdForKey(runKey: string): string {
  const digest = createHash("sha256").update(runKey).digest("hex");
  return `run_${digest.slice(0, 24)}`;
}

function runKeyOfJournal(journal: Journal): string {
  const submitted = journal.all.find((record) => record.type === "run.submitted");
  const request = submitted?.data.request as StoredRequest | undefined;
  return request?.runKey ?? "";
}

function validateSubmitRequest(req: RunnerSubmitRequest): void {
  if (typeof req.runKey !== "string" || req.runKey.length === 0) {
    throw new Error("runKey must be a non-empty string");
  }
  if (!Array.isArray(req.command) || req.command.length === 0) {
    throw new Error("command must be a non-empty argv array");
  }
  for (const part of req.command) {
    if (typeof part !== "string" || part.length === 0) {
      throw new Error("command entries must be non-empty strings");
    }
  }
  if (req.files) {
    for (const file of req.files as readonly RunnerFile[]) {
      if (typeof file.path !== "string" || file.path.length === 0) {
        throw new Error("file path must be a non-empty string");
      }
    }
  }
  // Secret keys are names only: anything value-shaped is refused so a
  // caller cannot accidentally persist a credential as a "key".
  if (req.secretEnvKeys !== undefined) {
    if (!Array.isArray(req.secretEnvKeys)) {
      throw new Error("secretEnvKeys must be an array of env names");
    }
    for (const name of req.secretEnvKeys) {
      if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error("secretEnvKeys entries must be POSIX env names");
      }
    }
  }
}

/** Convenience: a runner backed by an in-memory store (tests, embedded use). */
export function createMemoryRunner(
  adapter: RunnerAdapter,
  opts: Omit<DurableRunnerOptions, "store" | "adapter"> = {},
): { runner: DurableRunner; store: MemoryJournalStore } {
  const store = new MemoryJournalStore();
  return { runner: new DurableRunner({ ...opts, store, adapter }), store };
}

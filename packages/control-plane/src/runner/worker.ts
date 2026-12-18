/**
 * Durable runner worker: claims a queued automation run, executes it through an
 * injectable executor with heartbeats and checkpoints, and completes it with
 * success, a retryable failure or a terminal failure. Every state call carries
 * the lease token minted by `claim`; a 409 means the lease is gone and the
 * worker stops touching the run.
 *
 * The lease token is only ever sent in request bodies. It is never logged and
 * is redacted from any error message built here.
 */

import type {
  AutomationDto,
  AutomationRunDto,
  ExecutorResult,
  RunOutcome,
  RunnerApi,
  RunnerConfig,
  RunnerExecutor,
} from "./types.ts";

const HTTP_CONFLICT_STATUS = 409;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_ERROR_LENGTH = 500;
const MAX_ERROR_CLASS_LENGTH = 80;

export class LeaseConflictError extends Error {
  status = HTTP_CONFLICT_STATUS;

  constructor(message = "lease_conflict") {
    super(message);
    this.name = "LeaseConflictError";
  }
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function redactSecrets(message: string, secrets: (string | undefined)[]): string {
  let redacted = message;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

export interface HttpRunnerApiOptions {
  baseUrl: string;
  workspaceId: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class HttpRunnerApi implements RunnerApi {
  private readonly baseUrl: string;
  private readonly workspaceId: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpRunnerApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.workspaceId = options.workspaceId;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private workspacePath(suffix: string): string {
    return `${this.baseUrl}/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}${suffix}`;
  }

  private async request<T>(
    method: "GET" | "POST",
    url: string,
    body?: unknown,
    leaseToken?: string,
  ): Promise<T | null> {
    const headers: Record<string, string> = {};
    if (this.token !== undefined && this.token !== "") {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined) headers["content-type"] = "application/json";

    const response = await this.fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const text = await response.text();
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const record = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
      const errorBody =
        typeof record.error === "object" && record.error !== null ? (record.error as Record<string, unknown>) : {};
      const code = typeof errorBody.code === "string" ? errorBody.code.slice(0, 80) : undefined;
      const rawMessage = typeof errorBody.message === "string" ? errorBody.message.slice(0, 200) : undefined;
      const message = redactSecrets(rawMessage ?? code ?? response.statusText ?? "request_failed", [
        this.token,
        leaseToken,
      ]);
      if (response.status === HTTP_CONFLICT_STATUS) {
        throw new LeaseConflictError(message || "lease_conflict");
      }
      const detail = [code, message].filter((part): part is string => Boolean(part)).join(": ");
      throw new Error(`HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
    }

    return (data ?? null) as T | null;
  }

  async claim(req: { owner: string; leaseMs: number }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }> {
    const data = await this.request<{ run?: AutomationRunDto | null; leaseToken?: string }>(
      "POST",
      this.workspacePath("/automation-runs/claim"),
      { owner: req.owner, leaseMs: req.leaseMs },
    );
    if (!data || !data.run) return { run: null };
    return { run: data.run, leaseToken: data.leaseToken };
  }

  async getAutomation(automationId: string): Promise<AutomationDto | null> {
    try {
      const data = await this.request<{ automation?: AutomationDto | null }>(
        "GET",
        this.workspacePath(`/automations/${encodeURIComponent(automationId)}`),
      );
      return data?.automation ?? null;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("HTTP 404")) return null;
      throw error;
    }
  }

  async heartbeat(runId: string, leaseToken: string, extendMs: number): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/heartbeat`),
      { leaseToken, extendMs },
      leaseToken,
    );
  }

  async checkpoint(runId: string, leaseToken: string, seq: number, state: unknown): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/checkpoint`),
      { leaseToken, seq, state },
      leaseToken,
    );
  }

  async complete(
    runId: string,
    leaseToken: string,
    body: {
      status: "succeeded" | "failed";
      error?: string;
      errorClass?: string;
      retryable?: boolean;
      retryAfterMs?: number;
    },
  ): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/complete`),
      { ...body, leaseToken },
      leaseToken,
    );
  }
}

type ExecutionSettled =
  | { kind: "result"; result: ExecutorResult }
  | { kind: "error"; error: unknown };

export class DurableRunner {
  private readonly api: RunnerApi;
  private readonly executor: RunnerExecutor;
  private readonly config: RunnerConfig;
  private readonly nowIso: () => string;

  constructor(
    api: RunnerApi,
    executor: RunnerExecutor,
    config: RunnerConfig,
    nowIso: () => string = () => new Date().toISOString(),
  ) {
    this.api = api;
    this.executor = executor;
    this.config = config;
    this.nowIso = nowIso;
  }

  private leaseMs(): number {
    return positiveInt(this.config.leaseMs, DEFAULT_LEASE_MS);
  }

  private heartbeatIntervalMs(): number {
    return positiveInt(this.config.heartbeatIntervalMs, DEFAULT_HEARTBEAT_INTERVAL_MS);
  }

  private pollIntervalMs(): number {
    return nonNegativeInt(this.config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  }

  async runOnce(): Promise<RunOutcome> {
    const externalSignal = this.config.signal;
    if (externalSignal?.aborted) return { outcome: "idle" };

    const leaseMs = this.leaseMs();
    const claimed = await this.api.claim({ owner: this.config.owner, leaseMs });
    const run = claimed.run;
    const leaseToken = claimed.leaseToken;
    if (!run || !leaseToken) return { outcome: "idle" };

    const controller = new AbortController();
    let leaseLost = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let heartbeatInFlight = false;
    let externalListener: (() => void) | null = null;
    let abortListener: (() => void) | null = null;
    let resolveAbort: ((value: { aborted: true }) => void) | null = null;

    const stopHeartbeat = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const markLeaseLost = () => {
      leaseLost = true;
      stopHeartbeat();
      if (!controller.signal.aborted) controller.abort();
    };

    if (externalSignal) {
      externalListener = () => {
        if (!controller.signal.aborted) controller.abort();
      };
      if (externalSignal.aborted) externalListener();
      else externalSignal.addEventListener("abort", externalListener, { once: true });
    }

    const heartbeat = async () => {
      if (leaseLost || heartbeatInFlight) return;
      if (controller.signal.aborted) return;
      heartbeatInFlight = true;
      try {
        await this.api.heartbeat(run.id, leaseToken, leaseMs);
      } catch (error) {
        if (error instanceof LeaseConflictError) markLeaseLost();
        // Other heartbeat errors are transient: keep the timer running and retry.
      } finally {
        heartbeatInFlight = false;
      }
    };

    try {
      const automation = await this.api.getAutomation(run.automationId);

      await heartbeat();
      if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
      if (controller.signal.aborted) return this.abortedOutcome(run, leaseLost);

      timer = setInterval(() => {
        void heartbeat();
      }, this.heartbeatIntervalMs());
      timer.unref?.();

      let seq = Math.max(run.checkpointSeq ?? 0, 0);
      seq += 1;
      try {
        await this.api.checkpoint(run.id, leaseToken, seq, {
          phase: "started",
          attempt: run.attempt,
          at: this.nowIso(),
        });
      } catch (error) {
        if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
        throw error;
      }
      if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
      if (controller.signal.aborted) return this.abortedOutcome(run, leaseLost);

      const onCheckpoint = async (...args: unknown[]): Promise<void> => {
        const explicitSeq = args.length >= 2 && typeof args[0] === "number" ? args[0] : null;
        const state = args.length >= 2 && explicitSeq !== null ? args[1] : args[0];
        seq = explicitSeq !== null ? Math.max(seq + 1, Math.floor(explicitSeq)) : seq + 1;
        try {
          await this.api.checkpoint(run.id, leaseToken, seq, state);
        } catch (error) {
          if (error instanceof LeaseConflictError) markLeaseLost();
          throw error;
        }
      };

      const abortSentinel = { aborted: true as const };
      const abortPromise = new Promise<{ aborted: true }>((resolve) => {
        resolveAbort = resolve;
      });
      abortListener = () => {
        resolveAbort?.(abortSentinel);
      };
      if (controller.signal.aborted) abortListener();
      else controller.signal.addEventListener("abort", abortListener, { once: true });

      const execution: Promise<ExecutionSettled> = this.executor
        .execute({
          run,
          automation,
          checkpoint: run.checkpoint,
          onCheckpoint,
          signal: controller.signal,
        })
        .then(
          (result): ExecutionSettled => ({ kind: "result", result }),
          (error): ExecutionSettled => ({ kind: "error", error }),
        );

      const raced: ExecutionSettled | { aborted: true } = await Promise.race([execution, abortPromise]);
      if (abortListener) {
        controller.signal.removeEventListener("abort", abortListener);
        abortListener = null;
      }

      if ("aborted" in raced) return this.abortedOutcome(run, leaseLost);
      if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
      if (externalSignal?.aborted || controller.signal.aborted) return this.abortedOutcome(run, leaseLost);

      if (raced.kind === "result" && raced.result.status === "succeeded") {
        try {
          await this.api.complete(run.id, leaseToken, { status: "succeeded" });
        } catch (error) {
          if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
          throw error;
        }
        return {
          outcome: "succeeded",
          runId: run.id,
          attempt: run.attempt,
          ...(raced.result.output !== undefined ? { output: raced.result.output } : {}),
        };
      }

      let error: string;
      let errorClass: string;
      let retryable: boolean;
      let retryAfterMs: number | undefined;

      if (raced.kind === "error") {
        const thrown = raced.error;
        const message = thrown instanceof Error ? thrown.message : String(thrown ?? "");
        error = message.length > 0 ? message : "executor_exception";
        errorClass = "executor_exception";
        retryable = true;
      } else {
        const result = raced.result;
        error = result.error ?? "executor_failed";
        errorClass = result.errorClass ?? "executor";
        retryable = result.retryable === true;
        if (
          typeof result.retryAfterMs === "number" &&
          Number.isFinite(result.retryAfterMs) &&
          result.retryAfterMs >= 0
        ) {
          retryAfterMs = result.retryAfterMs;
        }
      }

      const shortError = error.slice(0, MAX_ERROR_LENGTH);
      const shortClass = errorClass.slice(0, MAX_ERROR_CLASS_LENGTH);
      const completeBody: {
        status: "failed";
        error: string;
        errorClass: string;
        retryable: boolean;
        retryAfterMs?: number;
      } = { status: "failed", error: shortError, errorClass: shortClass, retryable };
      if (retryAfterMs !== undefined) completeBody.retryAfterMs = retryAfterMs;

      try {
        await this.api.complete(run.id, leaseToken, completeBody);
      } catch (completeError) {
        if (completeError instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
        throw completeError;
      }

      if (retryable && run.attempt < run.maxAttempts) {
        return { outcome: "retried", runId: run.id, attempt: run.attempt, error: shortError, errorClass: shortClass };
      }
      return { outcome: "failed", runId: run.id, attempt: run.attempt, error: shortError, errorClass: shortClass };
    } catch (error) {
      if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
      throw error;
    } finally {
      stopHeartbeat();
      if (externalSignal && externalListener) externalSignal.removeEventListener("abort", externalListener);
      if (abortListener) controller.signal.removeEventListener("abort", abortListener);
    }
  }

  private abortedOutcome(run: AutomationRunDto, leaseLost: boolean): RunOutcome {
    if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
    return { outcome: "aborted", runId: run.id, attempt: run.attempt };
  }

  async runLoop(signal: AbortSignal | undefined = this.config.signal): Promise<void> {
    while (!signal?.aborted) {
      let outcome: RunOutcome;
      try {
        outcome = await this.runOnce();
      } catch {
        await this.sleep(this.pollIntervalMs(), signal);
        continue;
      }
      if (signal?.aborted) break;
      if (outcome.outcome === "idle") {
        await this.sleep(this.pollIntervalMs(), signal);
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

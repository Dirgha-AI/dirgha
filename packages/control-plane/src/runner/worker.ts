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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  AutomationDto,
  AutomationRunDto,
  ExecutorResult,
  ExecutorStepUsage,
  RelayArtifactSubmission,
  RelayLegContext,
  RunOutcome,
  RunnerApi,
  RunnerAvatar,
  RunnerConfig,
  RunnerExecutor,
  RunWaitDto,
  WaitResume,
} from "./types.ts";
import { parseRoleModels } from "../avatars/role-models.ts";

const HTTP_CONFLICT_STATUS = 409;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_ERROR_LENGTH = 500;
const MAX_ERROR_CLASS_LENGTH = 80;
const DEFAULT_WAIT_TIMEOUT_MS = 3_600_000;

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

function narrowAvatar(value: unknown): RunnerAvatar | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  const str = (key: string): string => (typeof record[key] === "string" ? (record[key] as string) : "");
  return {
    id: record.id,
    name: str("name"),
    role: str("role"),
    instructions: str("instructions"),
    model: str("model"),
    roleModels: parseRoleModels(
      typeof record.roleModels === "string"
        ? record.roleModels
        : JSON.stringify(record.roleModels ?? {}),
    ),
    status: str("status"),
  };
}

function narrowRelayLeg(value: unknown): RelayLegContext | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const str = (key: string): string => (typeof record[key] === "string" ? (record[key] as string) : "");
  if (str("relayId").length === 0 || str("legId").length === 0) return null;
  let baseArtifact: RelayLegContext["baseArtifact"] = null;
  const rawBase = record.baseArtifact;
  if (typeof rawBase === "object" && rawBase !== null) {
    const base = rawBase as Record<string, unknown>;
    if (typeof base.content === "string") {
      baseArtifact = {
        filename: typeof base.filename === "string" && base.filename.length > 0 ? base.filename : "artifact.txt",
        content: base.content,
        sha256: typeof base.sha256 === "string" ? base.sha256 : "",
      };
    }
  }
  const optionalString = (key: string): string | null =>
    typeof record[key] === "string" && (record[key] as string).length > 0 ? (record[key] as string) : null;
  return {
    runId: str("runId"),
    relayId: str("relayId"),
    legId: str("legId"),
    legNumber: typeof record.legNumber === "number" && Number.isFinite(record.legNumber) ? record.legNumber : 0,
    slotIndex: typeof record.slotIndex === "number" && Number.isFinite(record.slotIndex) ? record.slotIndex : 0,
    tier: optionalString("tier"),
    mode: optionalString("mode") ?? undefined,
    slotCount:
      typeof record.slotCount === "number" && Number.isFinite(record.slotCount) ? record.slotCount : undefined,
    goalPrompt: str("goalPrompt"),
    direction: record.direction === "maximize" ? "maximize" : "minimize",
    targetScore: typeof record.targetScore === "number" && Number.isFinite(record.targetScore) ? record.targetScore : null,
    baseScore: typeof record.baseScore === "number" && Number.isFinite(record.baseScore) ? record.baseScore : null,
    baseArtifact,
    avatarId: optionalString("avatarId"),
    artifactPath: optionalString("artifactPath") ?? "artifact.txt",
    instructions: typeof record.instructions === "string" ? record.instructions : null,
    model: typeof record.model === "string" ? record.model : null,
    roleModels: parseRoleModels(
      typeof record.roleModels === "string"
        ? record.roleModels
        : JSON.stringify(record.roleModels ?? {}),
    ),
  };
}

function relayPathSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  return cleaned.length > 0 ? cleaned : "x";
}

function isValidRelayArtifactPath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.length > 8) return false;
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      /^[A-Za-z0-9._-]+$/.test(segment) &&
      !/^[A-Za-z]:/.test(segment),
  );
}

function resolveRelayWorkspaceFile(workspaceDir: string, artifactPath: string): string {
  if (!isValidRelayArtifactPath(artifactPath)) throw new Error("invalid_artifact_path");
  const root = resolve(workspaceDir);
  const full = resolve(root, artifactPath);
  const rel = relative(root, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..\\`) || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("invalid_artifact_path");
  }
  return full;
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
    method: "GET" | "POST" | "PATCH",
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

  async claim(req: {
    owner: string;
    leaseMs: number;
    maxRuntimeMs?: number;
    capabilities?: string[];
    runnerId?: string;
  }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }> {
    const body: { owner: string; leaseMs: number; maxRuntimeMs?: number; capabilities?: string[]; runnerId?: string } = {
      owner: req.owner,
      leaseMs: req.leaseMs,
    };
    if (req.maxRuntimeMs !== undefined) body.maxRuntimeMs = req.maxRuntimeMs;
    if (req.capabilities !== undefined) body.capabilities = req.capabilities;
    if (req.runnerId !== undefined) body.runnerId = req.runnerId;
    const data = await this.request<{ run?: AutomationRunDto | null; leaseToken?: string }>(
      "POST",
      this.workspacePath("/automation-runs/claim"),
      body,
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

  async getAvatar(avatarId: string): Promise<RunnerAvatar | null> {
    try {
      const data = await this.request<{ avatar?: unknown }>(
        "GET",
        this.workspacePath(`/avatars/${encodeURIComponent(avatarId)}`),
      );
      return narrowAvatar(data?.avatar);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("HTTP 404")) return null;
      throw error;
    }
  }

  async recordStepCost(
    runId: string,
    leaseToken: string,
    body: { avatarId?: string | null; usage: ExecutorStepUsage },
  ): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/step-cost`),
      { ...body, leaseToken },
      leaseToken,
    );
  }

  async updateAvatarStatus(avatarId: string, status: "working" | "idle"): Promise<void> {
    await this.request(
      "PATCH",
      this.workspacePath(`/avatars/${encodeURIComponent(avatarId)}`),
      { status },
    );
  }

  async writeMemory(avatarId: string, content: string, category: "fact" | "decision" = "fact"): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/avatars/${encodeURIComponent(avatarId)}/memories`),
      { content, category: category ?? "fact" },
    );
  }

  async registerRunner(name: string, capabilities: string[]): Promise<string | null> {
    const data = await this.request<{ runner?: { id?: unknown } | null }>(
      "POST",
      this.workspacePath("/runners/register"),
      { name, capabilities },
    );
    const id = data?.runner?.id;
    return typeof id === "string" && id.length > 0 ? id : null;
  }

  async heartbeatRunner(runnerId: string, status: "online" | "busy" | "offline"): Promise<void> {
    await this.request(
      "POST",
      this.workspacePath(`/runners/${encodeURIComponent(runnerId)}/heartbeat`),
      { status },
    );
  }

  async getRelayLeg(runId: string): Promise<RelayLegContext | null> {
    try {
      const data = await this.request<{ leg?: unknown }>(
        "GET",
        this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/relay-leg`),
      );
      return narrowRelayLeg(data?.leg);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("HTTP 404")) return null;
      throw error;
    }
  }

  async waitForSignal(
    runId: string,
    leaseToken: string,
    body: {
      signal?: string;
      kind?: "signal" | "approval";
      approvalId?: string;
      expiresInMs?: number;
      payload?: unknown;
    },
  ): Promise<{ run: AutomationRunDto; wait: RunWaitDto }> {
    const data = await this.request<{ run: AutomationRunDto; wait: RunWaitDto }>(
      "POST",
      this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/wait`),
      { ...body, leaseToken },
      leaseToken,
    );
    if (!data) throw new Error("wait_failed");
    return data;
  }

  async submitRelayArtifact(
    runId: string,
    leaseToken: string,
    body: { content: string },
  ): Promise<RelayArtifactSubmission | null> {
    try {
      return await this.request<RelayArtifactSubmission>(
        "POST",
        this.workspacePath(`/automation-runs/${encodeURIComponent(runId)}/relay-artifact`),
        { leaseToken, content: body.content },
        leaseToken,
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("HTTP 404")) return null;
      throw error;
    }
  }
}

function parseWaitResume(value: unknown): WaitResume | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.waitId !== "string" || typeof record.signal !== "string") return null;
  return {
    waitId: record.waitId,
    signal: record.signal,
    kind: record.kind === "approval" ? "approval" : "signal",
    approvalId: typeof record.approvalId === "string" && record.approvalId.length > 0 ? record.approvalId : null,
    status: typeof record.status === "string" ? record.status : "resumed",
    payload: record.payload,
  };
}

type ExecutionSettled =
  | { kind: "result"; result: ExecutorResult }
  | { kind: "error"; error: unknown };

export class DurableRunner {
  private readonly api: RunnerApi;
  private readonly executor: RunnerExecutor;
  private readonly config: RunnerConfig;
  private readonly nowIso: () => string;
  private runnerId: string | null = null;
  private registrationAttempted = false;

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

  /**
   * Remaining max-runtime budget for a claimed run, in relative milliseconds.
   * Server claims stamp `heartbeatAt` and `deadlineAt` with the same clock, so
   * their difference is the budget regardless of local wall-clock skew; a
   * configured budget is the fallback for older servers or test doubles.
   */
  private deadlineDelayMs(run: AutomationRunDto, configuredMaxRuntimeMs?: number): number | null {
    const deadlineMs = typeof run.deadlineAt === "string" ? Date.parse(run.deadlineAt) : NaN;
    if (Number.isFinite(deadlineMs)) {
      const anchorRaw = run.heartbeatAt ?? run.startedAt;
      const anchorMs = typeof anchorRaw === "string" ? Date.parse(anchorRaw) : NaN;
      if (Number.isFinite(anchorMs)) return Math.max(0, deadlineMs - anchorMs);
    }
    const runBudget =
      typeof run.maxRuntimeMs === "number" && Number.isFinite(run.maxRuntimeMs) && run.maxRuntimeMs > 0
        ? Math.floor(run.maxRuntimeMs)
        : undefined;
    const budget = runBudget ?? configuredMaxRuntimeMs;
    if (budget !== undefined && budget > 0) return budget;
    return null;
  }
  private runnerCapabilities(): string[] {
    const configured = this.config.capabilities;
    if (configured === undefined) return ["automations"];
    return configured.map((capability) => capability.trim()).filter((capability) => capability.length > 0);
  }

  /** Best-effort, once per instance: register this worker with the runner registry. */
  private async ensureRegistered(): Promise<string | null> {
    if (this.config.autoRegister === false) return null;
    if (!this.registrationAttempted) {
      this.registrationAttempted = true;
      try {
        const id = await this.api.registerRunner(this.config.owner, this.runnerCapabilities());
        this.runnerId = typeof id === "string" && id.length > 0 ? id : null;
      } catch {
        this.runnerId = null;
      }
    }
    return this.runnerId;
  }

  async runOnce(): Promise<RunOutcome> {
    const externalSignal = this.config.signal;
    if (externalSignal?.aborted) return { outcome: "idle" };

    const leaseMs = this.leaseMs();
    const configuredMaxRuntimeMs =
      this.config.maxRuntimeMs !== undefined && Number.isFinite(this.config.maxRuntimeMs)
        ? positiveInt(this.config.maxRuntimeMs, 1)
        : undefined;
    await this.ensureRegistered();
    const claimed = await this.api.claim({
      owner: this.config.owner,
      leaseMs,
      ...(configuredMaxRuntimeMs !== undefined ? { maxRuntimeMs: configuredMaxRuntimeMs } : {}),
      capabilities: this.runnerCapabilities(),
      ...(this.runnerId ? { runnerId: this.runnerId } : {}),
    });
    const claimedAtRealMs = Date.now();
    const run = claimed.run;
    const leaseToken = claimed.leaseToken;
    if (!run || !leaseToken) return { outcome: "idle" };

    const controller = new AbortController();
    let leaseLost = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let deadlineExceeded = false;
    let heartbeatInFlight = false;
    let externalListener: (() => void) | null = null;
    let abortListener: (() => void) | null = null;
    let resolveAbort: ((value: { aborted: true }) => void) | null = null;
    let workingAvatarId: string | null = null;
    let runnerMarkedBusy = false;
    let relay: RelayLegContext | null = null;
    let relayWorkspaceDir: string | null = null;
    const deadlineDelayMs = this.deadlineDelayMs(run, configuredMaxRuntimeMs);

    const stopHeartbeat = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const stopDeadline = () => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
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

      // Best-effort avatar loading: a bound Avatar supplies instructions and
      // model to the executor and is marked working for the duration of the run.
      let avatar: RunnerAvatar | null = null;
      const avatarId =
        typeof automation?.avatarId === "string" && automation.avatarId.length > 0 ? automation.avatarId : null;
      if (avatarId) {
        try {
          avatar = await this.api.getAvatar(avatarId);
        } catch {
          avatar = null;
        }
        if (avatar) {
          try {
            await this.api.updateAvatarStatus(avatar.id, "working");
            workingAvatarId = avatar.id;
          } catch {
            // Status is advisory; never abort the run for it.
          }
        }
      }

      // Best-effort relay leg brief: only relay-bound runs have one; non-relay
      // runs make no extra API call and keep their exact previous behaviour.
      if (run.relayLegId) {
        try {
          relay = await this.api.getRelayLeg(run.id);
        } catch {
          relay = null;
        }
      }

      await heartbeat();
      if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
      if (controller.signal.aborted) return this.abortedOutcome(run, leaseLost);

      timer = setInterval(() => {
        void heartbeat();
      }, this.heartbeatIntervalMs());
      timer.unref?.();

      let seq = Math.max(run.checkpointSeq ?? 0, 0);
      let latestCheckpoint: unknown = run.checkpoint;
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

      // Relay leg: fresh throwaway workspace seeded ONLY with the current best
      // artifact at `artifactPath`. No memory, chat, prior leg dir or tooling.
      let relaySetupError: string | null = null;
      if (relay) {
        try {
          const relayRoot = this.config.relayWorkspaceRoot ?? tmpdir();
          mkdirSync(relayRoot, { recursive: true });
          relayWorkspaceDir = mkdtempSync(
            join(
              relayRoot,
              `relay-${relayPathSegment(relay.relayId)}-s${relay.slotIndex}-${relayPathSegment(relay.legId)}-`,
            ),
          );
          if (relay.baseArtifact) {
            const target = resolveRelayWorkspaceFile(relayWorkspaceDir, relay.artifactPath);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, relay.baseArtifact.content, "utf8");
          }
        } catch (error) {
          relaySetupError = (error instanceof Error ? error.message : String(error ?? "")).slice(0, MAX_ERROR_LENGTH) ||
            "relay_workspace_failed";
          if (relayWorkspaceDir !== null) {
            try {
              rmSync(relayWorkspaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
            } catch {
              // Best-effort cleanup; the finally block also removes the leg dir.
            }
            relayWorkspaceDir = null;
          }
        }
        if (relaySetupError === null) {
          seq += 1;
          try {
            await this.api.checkpoint(run.id, leaseToken, seq, {
              phase: "relay_leg",
              relayId: relay.relayId,
              legId: relay.legId,
              legNumber: relay.legNumber,
              slotIndex: relay.slotIndex,
              tier: relay.tier ?? null,
              mode: relay.mode ?? "single",
              targetScore: relay.targetScore,
              baseArtifactSha256: relay.baseArtifact?.sha256 ?? null,
            });
          } catch (error) {
            if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
            throw error;
          }
          if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
          if (controller.signal.aborted) return this.abortedOutcome(run, leaseLost);
        }
      }

      if (this.runnerId) {
        runnerMarkedBusy = true;
        try {
          await this.api.heartbeatRunner(this.runnerId, "busy");
        } catch {
          // Runner presence is advisory; never fail the run for it.
        }
      }

      const onCheckpoint = async (...args: unknown[]): Promise<void> => {
        const explicitSeq = args.length >= 2 && typeof args[0] === "number" ? args[0] : null;
        const state = args.length >= 2 && explicitSeq !== null ? args[1] : args[0];
        seq = explicitSeq !== null ? Math.max(seq + 1, Math.floor(explicitSeq)) : seq + 1;
        latestCheckpoint = state;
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

      // Max-runtime deadline: abort the executor (which kills a runaway child
      // process via the signal) and complete with max_runtime_exceeded so the
      // normal retry policy requeues while attempts remain or fails terminally.
      if (deadlineDelayMs !== null) {
        const remainingMs = Math.max(0, deadlineDelayMs - Math.max(0, Date.now() - claimedAtRealMs));
        if (remainingMs === 0) {
          deadlineExceeded = true;
          if (!controller.signal.aborted) controller.abort();
        } else {
          deadlineTimer = setTimeout(() => {
            deadlineTimer = null;
            deadlineExceeded = true;
            if (!controller.signal.aborted) controller.abort();
          }, remainingMs);
          deadlineTimer.unref?.();
        }
      }

      const execution: Promise<ExecutionSettled> =
        relaySetupError !== null
          ? Promise.resolve({
              kind: "result",
              result: {
                status: "failed",
                error: relaySetupError,
                errorClass: "relay_workspace",
                retryable: true,
              },
            })
          : this.executor
              .execute({
                run,
                automation,
                avatar,
                checkpoint: run.checkpoint,
                onCheckpoint,
                signal: controller.signal,
                ...(parseWaitResume(run.waitResult) ? { resume: parseWaitResume(run.waitResult) } : {}),
                ...(relay ? { relay, workspaceDir: relayWorkspaceDir ?? undefined } : {}),
              })
              .then(
                (result): ExecutionSettled => ({ kind: "result", result }),
                (error): ExecutionSettled => ({ kind: "error", error }),
              );

      const raced: ExecutionSettled | { aborted: true } = await Promise.race([execution, abortPromise]);
      stopDeadline();
      if (abortListener) {
        controller.signal.removeEventListener("abort", abortListener);
        abortListener = null;
      }

      if (leaseLost) return { outcome: "lease_conflict", runId: run.id };
      if (deadlineExceeded) {
        seq += 1;
        try {
          await this.api.checkpoint(run.id, leaseToken, seq, {
            phase: "deadline_exceeded",
            deadlineAt: run.deadlineAt ?? null,
            attempt: run.attempt,
          });
        } catch (checkpointError) {
          if (checkpointError instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
          // Deadline enforcement still completes even if the advisory checkpoint fails.
        }
        const deadlineError = "max_runtime_exceeded";
        try {
          await this.api.complete(run.id, leaseToken, {
            status: "failed",
            error: deadlineError,
            errorClass: deadlineError,
            retryable: true,
          });
        } catch (completeError) {
          if (completeError instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
          throw completeError;
        }
        if (run.attempt < run.maxAttempts) {
          return { outcome: "retried", runId: run.id, attempt: run.attempt, error: deadlineError, errorClass: deadlineError };
        }
        return { outcome: "failed", runId: run.id, attempt: run.attempt, error: deadlineError, errorClass: deadlineError };
      }
      if ("aborted" in raced) return this.abortedOutcome(run, leaseLost);
      if (externalSignal?.aborted || controller.signal.aborted) return this.abortedOutcome(run, leaseLost);

      // Best-effort per-step cost ledger report (executors that invoke a model
      // attach usage; command executors do not). Never fail the run for it.
      if (raced.kind === "result" && raced.result.usage && this.api.recordStepCost) {
        try {
          await this.api.recordStepCost(run.id, leaseToken, {
            avatarId: avatar?.id ?? null,
            usage: raced.result.usage,
          });
        } catch (error) {
          if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
        }
      }

      if (raced.kind === "result" && raced.result.status === "succeeded") {
        if (relay) {
          // Relay leg: submit the artifact for host evaluation before marking
          // the run succeeded, and never write generic memory write-back.
          const artifactContent = raced.result.artifact?.content ?? raced.result.output ?? "";
          let relaySubmitError: string | null = null;
          try {
            const submission = await this.api.submitRelayArtifact(run.id, leaseToken, { content: artifactContent });
            if (submission === null) relaySubmitError = "relay_leg_not_found";
          } catch (error) {
            if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
            const message = error instanceof Error ? error.message : String(error ?? "");
            relaySubmitError = message.slice(0, MAX_ERROR_LENGTH) || "relay_submit_failed";
          }
          if (relaySubmitError !== null) {
            try {
              await this.api.complete(run.id, leaseToken, {
                status: "failed",
                error: relaySubmitError,
                errorClass: "relay_submit_failed",
                retryable: false,
              });
            } catch (error) {
              if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
              throw error;
            }
            return {
              outcome: "failed",
              runId: run.id,
              attempt: run.attempt,
              error: relaySubmitError,
              errorClass: "relay_submit_failed",
            };
          }
          try {
            await this.api.complete(run.id, leaseToken, { status: "succeeded" });
          } catch (error) {
            if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
            throw error;
          }
          const relayOutput = raced.result.output;
          return {
            outcome: "succeeded",
            runId: run.id,
            attempt: run.attempt,
            ...(relayOutput !== undefined ? { output: relayOutput } : {}),
          };
        }
        try {
          await this.api.complete(run.id, leaseToken, { status: "succeeded" });
        } catch (error) {
          if (error instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
          throw error;
        }
        const output = raced.result.output;
        if (!run.relayLegId && avatar && typeof output === "string" && output.trim().length > 0) {
          const label = automation?.name ?? run.automationId;
          const content = `Automation "${label}": ${output.trim().slice(0, 480)}`;
          try {
            await this.api.writeMemory(avatar.id, content, "fact");
          } catch {
            // Memory write-back is best-effort; completion already succeeded.
          }
        }
        return {
          outcome: "succeeded",
          runId: run.id,
          attempt: run.attempt,
          ...(output !== undefined ? { output } : {}),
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
        if (result.status === "failed" && result.errorClass === "approval_required") {
          // Durable wait: park the run in `waiting` on a named signal or
          // approval instead of failing. The lease is cleared by the control
          // plane, the attempt count is untouched, and no retry backoff is
          // burned while a human decides.
          const approvalId =
            typeof result.approvalId === "string" && result.approvalId.trim().length > 0
              ? result.approvalId.trim()
              : undefined;
          const signal =
            (typeof result.signal === "string" && result.signal.trim().length > 0
              ? result.signal.trim()
              : approvalId
                ? `approval:${approvalId}`
                : "approval");
          const kind = approvalId ? "approval" : "signal";
          const timeoutCandidate =
            typeof result.waitTimeoutMs === "number" && Number.isFinite(result.waitTimeoutMs) && result.waitTimeoutMs >= 0
              ? result.waitTimeoutMs
              : typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs) && result.retryAfterMs >= 0
                ? result.retryAfterMs
                : DEFAULT_WAIT_TIMEOUT_MS;
          const expiresInMs = Math.max(1000, Math.floor(timeoutCandidate || DEFAULT_WAIT_TIMEOUT_MS));
          seq += 1;
          const priorCheckpoint =
            typeof latestCheckpoint === "object" && latestCheckpoint !== null && !Array.isArray(latestCheckpoint)
              ? (latestCheckpoint as Record<string, unknown>)
              : {};
          try {
            await this.api.checkpoint(run.id, leaseToken, seq, {
              ...priorCheckpoint,
              phase: "waiting",
              errorClass: "approval_required",
              signal,
              ...(approvalId ? { approvalId } : {}),
            });
          } catch (checkpointError) {
            if (!(checkpointError instanceof LeaseConflictError)) throw checkpointError;
          }
          stopHeartbeat();
          let waited: { run: AutomationRunDto; wait: RunWaitDto };
          try {
            waited = await this.api.waitForSignal(run.id, leaseToken, {
              signal,
              kind,
              ...(approvalId ? { approvalId } : {}),
              expiresInMs,
              payload: { error: result.error ?? "approval_required" },
            });
          } catch (waitError) {
            if (waitError instanceof LeaseConflictError) return { outcome: "lease_conflict", runId: run.id };
            throw waitError;
          }
          return {
            outcome: "waiting",
            runId: run.id,
            attempt: run.attempt,
            waitId: waited.wait.id,
            signal,
            expiresAt: waited.wait.expiresAt,
          };
        }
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
      stopDeadline();
      if (relayWorkspaceDir !== null) {
        try {
          rmSync(relayWorkspaceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
        } catch {
          // Best-effort cleanup of the throwaway leg workspace.
        }
        relayWorkspaceDir = null;
      }
      if (workingAvatarId !== null) {
        try {
          await this.api.updateAvatarStatus(workingAvatarId, "idle");
        } catch {
          // Best-effort status reset, even on failure, abort or lease conflict.
        }
      }
      if (runnerMarkedBusy && this.runnerId) {
        try {
          await this.api.heartbeatRunner(this.runnerId, "online");
        } catch {
          // Best-effort runner heartbeat; never mask the run outcome.
        }
      }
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

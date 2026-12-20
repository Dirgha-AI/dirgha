/**
 * Contract types for the durable automation-run runner: the wire DTOs from the
 * control plane, the injectable executor seam and the worker API surface.
 */

export interface AutomationRunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "skipped" | "cancelled";
  trigger: string;
  runId: string | null;
  error: string | null;
  relayLegId?: string | null;
  priority?: number;
  requiredCapabilities?: string[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  nextAttemptAt: string | null;
  checkpointSeq: number;
  checkpoint: unknown;
  maxRuntimeMs?: number;
  deadlineAt?: string | null;
  scheduledFor?: string | null;
  updatedAt: string | null;
  waitResult?: unknown;
}

export interface RunWaitDto {
  id: string;
  runId: string;
  workspaceId: string;
  signal: string;
  kind: "signal" | "approval";
  approvalId: string | null;
  status: "waiting" | "resumed" | "expired" | "cancelled" | "refused";
  resolution: string | null;
  payload: unknown;
  result: unknown;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface WaitResume {
  waitId: string;
  signal: string;
  kind: "signal" | "approval";
  approvalId: string | null;
  status: string;
  payload: unknown;
}

export interface AutomationDto {
  id: string;
  name: string;
  prompt: string;
  avatarId?: string | null;
  [k: string]: unknown;
}

export type RunnerRoleModelMap = Partial<Record<"planner" | "writer" | "reviewer", string>>;

export interface RunnerAvatar {
  id: string;
  name: string;
  role: string;
  instructions: string;
  model: string;
  /** Optional per-role model overrides; absent roles fall back to `model`. */
  roleModels?: RunnerRoleModelMap;
  status: string;
}

export interface CheckpointCallback {
  (state: unknown): Promise<void>;
  (seq: number, state: unknown): Promise<void>;
}

export interface RelayLegBaseArtifact {
  filename: string;
  content: string;
  sha256: string;
}

/**
 * Brief for one relay leg. Deliberately contains only the goal, direction,
 * one numeric target, current best score and the current best artifact (plus
 * the bound Avatar's instructions/model snapshot). Never carries memory, chat,
 * prior leg outputs or evaluator configuration.
 */
export interface RelayLegContext {
  runId: string;
  relayId: string;
  legId: string;
  legNumber: number;
  slotIndex: number;
  tier?: string | null;
  mode?: string;
  slotCount?: number;
  goalPrompt: string;
  direction: "minimize" | "maximize";
  targetScore: number | null;
  baseScore: number | null;
  baseArtifact: RelayLegBaseArtifact | null;
  avatarId: string | null;
  artifactPath: string;
  instructions?: string | null;
  model?: string | null;
  roleModels?: RunnerRoleModelMap;
}

export interface RelayArtifactSubmission {
  artifact: { sha256: string; bytes: number };
  score: number | null;
  ok: boolean;
  verdict: string;
  accepted: boolean;
  bestScore: number | null;
  relayStatus: string;
  nextLegId: string | null;
  nextLegIds?: string[];
}

export interface ExecutorInput {
  run: AutomationRunDto;
  automation: AutomationDto | null;
  avatar?: RunnerAvatar | null;
  checkpoint: unknown;
  onCheckpoint: CheckpointCallback;
  signal?: AbortSignal;
  /** Present when this attempt resumes a run that was parked on a wait. */
  resume?: WaitResume | null;
  /** Present only when this run executes a relay leg. */
  relay?: RelayLegContext | null;
  /** Clean per-leg workspace directory created by the runner for relay legs. */
  workspaceDir?: string;
}

export interface ExecutorStepUsage {
  model: string;
  provider: string;
  role: "planner" | "writer" | "reviewer";
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Estimated USD when pricing is known; null when unknown. */
  costUsd: number | null;
  pricing: "known" | "free" | "estimated" | "unknown";
}

export interface ExecutorResult {
  status: "succeeded" | "failed";
  output?: string;
  error?: string;
  errorClass?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  /** Named durable signal to wait on instead of failing (with errorClass approval_required). */
  signal?: string;
  /** Approval bound to an approval wait; implies kind "approval". */
  approvalId?: string;
  /** Deadline for the wait in milliseconds (defaults to retryAfterMs or one hour). */
  waitTimeoutMs?: number;
  /** Candidate artifact produced by a relay leg (falls back to `output`). */
  artifact?: { content: string; filename?: string };
  /** Per-call model usage for the per-step cost ledger, when reported. */
  usage?: ExecutorStepUsage;
}

export interface RunnerExecutor {
  execute(input: ExecutorInput): Promise<ExecutorResult>;
}

export interface RunnerApi {
  claim(req: {
    owner: string;
    leaseMs: number;
    maxRuntimeMs?: number;
    capabilities?: string[];
    runnerId?: string;
  }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }>;
  getAutomation(automationId: string): Promise<AutomationDto | null>;
  heartbeat(runId: string, leaseToken: string, extendMs: number): Promise<void>;
  checkpoint(runId: string, leaseToken: string, seq: number, state: unknown): Promise<void>;
  complete(
    runId: string,
    leaseToken: string,
    body: {
      status: "succeeded" | "failed";
      error?: string;
      errorClass?: string;
      retryable?: boolean;
      retryAfterMs?: number;
    },
  ): Promise<void>;
  getAvatar(avatarId: string): Promise<RunnerAvatar | null>;
  /** Optional best-effort per-step cost reporting for the ledger. */
  recordStepCost?(
    runId: string,
    leaseToken: string,
    body: {
      avatarId?: string | null;
      usage: ExecutorStepUsage;
    },
  ): Promise<void>;
  updateAvatarStatus(avatarId: string, status: "working" | "idle"): Promise<void>;
  writeMemory(avatarId: string, content: string, category?: "fact" | "decision"): Promise<void>;
  registerRunner(name: string, capabilities: string[]): Promise<string | null>;
  heartbeatRunner(runnerId: string, status: "online" | "busy" | "offline"): Promise<void>;
  /** Relay leg brief for a relay-bound run; null for non-relay runs. */
  getRelayLeg(runId: string): Promise<RelayLegContext | null>;
  /** Park the run in `waiting` on a named signal or approval, clearing the lease. */
  waitForSignal(
    runId: string,
    leaseToken: string,
    body: {
      signal?: string;
      kind?: "signal" | "approval";
      approvalId?: string;
      expiresInMs?: number;
      payload?: unknown;
    },
  ): Promise<{ run: AutomationRunDto; wait: RunWaitDto }>;
  /** Submit a relay candidate artifact; host evaluates, arbitrates and advances. */
  submitRelayArtifact(
    runId: string,
    leaseToken: string,
    body: { content: string },
  ): Promise<RelayArtifactSubmission | null>;
}

export interface RunnerConfig {
  baseUrl: string;
  workspaceId: string;
  owner: string;
  token?: string;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  /** Requested per-run max runtime budget in ms; server default applies if omitted. */
  maxRuntimeMs?: number;
  autoRegister?: boolean;
  signal?: AbortSignal;
  /** Capabilities this runner declares for registration and claim matching (default `["automations"]`). */
  capabilities?: string[];
  /** Root directory for per-leg relay workspaces (default OS temp dir). */
  relayWorkspaceRoot?: string;
}

export type RunOutcome =
  | { outcome: "idle" }
  | { outcome: "succeeded"; runId: string; attempt: number; output?: string }
  | { outcome: "retried"; runId: string; attempt: number; error: string; errorClass?: string }
  | { outcome: "waiting"; runId: string; attempt: number; waitId: string; signal: string; expiresAt: string }
  | { outcome: "failed"; runId: string; attempt: number; error: string; errorClass?: string }
  | { outcome: "lease_conflict"; runId: string }
  | { outcome: "aborted"; runId: string; attempt: number };

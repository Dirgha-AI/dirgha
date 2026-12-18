/**
 * Contract types for the durable automation-run runner: the wire DTOs from the
 * control plane, the injectable executor seam and the worker API surface.
 */

export interface AutomationRunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: "queued" | "running" | "succeeded" | "failed" | "skipped";
  trigger: string;
  runId: string | null;
  error: string | null;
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
  updatedAt: string | null;
}

export interface AutomationDto {
  id: string;
  name: string;
  prompt: string;
  avatarId?: string | null;
  [k: string]: unknown;
}

export interface RunnerAvatar {
  id: string;
  name: string;
  role: string;
  instructions: string;
  model: string;
  status: string;
}

export interface CheckpointCallback {
  (state: unknown): Promise<void>;
  (seq: number, state: unknown): Promise<void>;
}

export interface ExecutorInput {
  run: AutomationRunDto;
  automation: AutomationDto | null;
  avatar?: RunnerAvatar | null;
  checkpoint: unknown;
  onCheckpoint: CheckpointCallback;
  signal?: AbortSignal;
}

export interface ExecutorResult {
  status: "succeeded" | "failed";
  output?: string;
  error?: string;
  errorClass?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}

export interface RunnerExecutor {
  execute(input: ExecutorInput): Promise<ExecutorResult>;
}

export interface RunnerApi {
  claim(req: { owner: string; leaseMs: number }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }>;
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
  updateAvatarStatus(avatarId: string, status: "working" | "idle"): Promise<void>;
  writeMemory(avatarId: string, content: string, category?: "fact" | "decision"): Promise<void>;
  registerRunner(name: string, capabilities: string[]): Promise<string | null>;
  heartbeatRunner(runnerId: string, status: "online" | "busy" | "offline"): Promise<void>;
}

export interface RunnerConfig {
  baseUrl: string;
  workspaceId: string;
  owner: string;
  token?: string;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  autoRegister?: boolean;
  signal?: AbortSignal;
}

export type RunOutcome =
  | { outcome: "idle" }
  | { outcome: "succeeded"; runId: string; attempt: number; output?: string }
  | { outcome: "retried"; runId: string; attempt: number; error: string; errorClass?: string }
  | { outcome: "failed"; runId: string; attempt: number; error: string; errorClass?: string }
  | { outcome: "lease_conflict"; runId: string }
  | { outcome: "aborted"; runId: string; attempt: number };

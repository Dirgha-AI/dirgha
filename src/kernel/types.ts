/**
 * Canonical message and event types.
 *
 * Every layer above kernel consumes these types. Providers emit events,
 * tools consume tool-use parts and emit tool-result parts, surfaces render
 * events, the daemon streams events over RPC. One shape, everywhere.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ThinkingPart {
  type: "thinking";
  text: string;
  signature?: string;
}

export interface ToolUsePart {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultPart {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
}

export type ContentPart =
  | TextPart
  | ThinkingPart
  | ToolUsePart
  | ToolResultPart;

export interface Message {
  role: Role;
  content: string | ContentPart[];
  name?: string;
}

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_turns"
  | "max_tokens"
  | "stop_sequence"
  | "error"
  | "aborted"
  | "loop"
  | "budget";

export interface UsageTotal {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

/** Loop patterns recognised by the kernel loop guard. */
export type LoopPattern =
  | "repeated_tool_call"
  | "repeated_refusal"
  | "repeated_error"
  | "repeated_content"
  | "output_stagnation"
  | "no_progress_turns"
  | "doom_loop"
  | "question_unanswered";

/** Resource caps enforced by the kernel agent loop. */
export type BudgetCapKind =
  | "tokens"
  | "input_tokens"
  | "output_tokens"
  | "cost"
  | "cost_usd"
  | "steps"
  | "tool_calls"
  | "sandbox_calls"
  | "sandbox_ms"
  | "time";

/**
 * Hard caps for a single agent-loop run. Counters and wall-clock time are
 * deterministic when an explicit `clock` is supplied on the loop config.
 */
export interface LoopBudget {
  /** Input + output tokens across the run. */
  maxTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxCostUsd?: number;
  /** Model turns (steps) executed by the loop. */
  maxSteps?: number;
  /** Tool calls executed by the loop. */
  maxToolCalls?: number;
  /** Wall-clock milliseconds since the loop started. */
  maxWallClockMs?: number;
}

/** Snapshot of progress persisted when a loop stops at a cap or on a loop. */
export interface LoopProgress {
  turnCount: number;
  stepCount: number;
  toolCallCount: number;
  messageCount: number;
  usage: UsageTotal;
}

export interface LoopCheckpoint {
  schema: "dirgha.goal-checkpoint/1";
  checkpointId: string;
  sessionId: string;
  createdAt: string;
  /** Loop stop reason that caused the checkpoint (e.g. "loop" or "budget"). */
  reason: string;
  /** Machine-readable trigger (loop pattern or cap kind). */
  trigger: string;
  detail: string;
  resumable: true;
  progress: LoopProgress;
}

export interface EscalationArtifact {
  schema: "dirgha.goal-escalation/1";
  id: string;
  sessionId: string;
  createdAt: string;
  kind: "loop" | "stall" | "cap";
  trigger: string;
  reason: string;
  message: string;
  resumable: true;
  checkpointId: string;
  progress: LoopProgress;
  resumeHint: string;
}

export type AgentEvent =
  | { type: "agent_start"; sessionId: string; model: string }
  | { type: "turn_start"; turnId: string; turnIndex: number }
  | { type: "text_start" }
  | { type: "text_delta"; delta: string }
  | { type: "text_end" }
  | { type: "thinking_start" }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_end" }
  | { type: "toolcall_start"; id: string; name: string }
  | { type: "toolcall_delta"; id: string; deltaJson: string }
  | { type: "toolcall_end"; id: string; input: unknown; name?: string }
  | { type: "tool_exec_start"; id: string; name: string; input: unknown }
  | { type: "tool_exec_progress"; id: string; message: string }
  | {
      type: "tool_exec_end";
      id: string;
      output: string;
      isError: boolean;
      durationMs: number;
      metadata?: Record<string, unknown>;
    }
  | {
      type: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
    }
  | { type: "turn_end"; turnId: string; stopReason: StopReason }
  /**
   * Provider finish reason mapped to the canonical stop-reason vocabulary.
   * Emitted by streaming adapters when the wire format reports one; the
   * output-anomaly guard uses it to distinguish length truncation from a
   * normal stop.
   */
  | { type: "stop_reason"; reason: StopReason }
  /**
   * Receipted output-anomaly guard decision: sanitisation, deterministic
   * literal tool-call rebuild, guided/silent retry, length continuation, or
   * stripped/placeholder fallback. Recovery never grants permission and never
   * erases a denial; the decision is recorded for audit.
   */
  | {
      type: "output_anomaly";
      sessionId: string;
      turnIndex: number;
      attempt: number;
      tag: string;
      action: "accept" | "retry" | "rebuild" | "strip" | "placeholder";
      retry: boolean;
      sanitized: boolean;
      stopReason: StopReason;
      fingerprint?: string;
    }
  | {
      /** One successful provider call, priced honestly (costUsd null = unknown pricing). */
      type: "step_cost";
      sessionId: string;
      turnIndex: number;
      role: string;
      model: string;
      provider: string;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number | null;
      pricing: "known" | "free" | "estimated" | "unknown";
    }
  | {
      type: "agent_end";
      sessionId: string;
      stopReason: StopReason;
      usage: UsageTotal;
    }
  | {
      type: "error";
      message: string;
      code?: string;
      reason?: string;
      retryable?: boolean;
      failoverModel?: string;
      userMessage?: string;
    }
  | {
      type: "loop_detected";
      sessionId: string;
      pattern: LoopPattern;
      reason: string;
      turnIndex: number;
      turnCount: number;
      stepCount: number;
      toolCallCount: number;
    }
  | {
      type: "budget_exceeded";
      sessionId: string;
      cap: BudgetCapKind;
      limit: number;
      actual: number;
      message: string;
      turnCount: number;
      stepCount: number;
      toolCallCount: number;
    }
  | {
      type: "checkpoint_saved";
      sessionId: string;
      checkpointId: string;
      reason: string;
      trigger: string;
      turnCount: number;
      stepCount: number;
      toolCallCount: number;
      messageCount: number;
    }
  | {
      type: "escalation";
      sessionId: string;
      artifact: EscalationArtifact;
    }
  // Synthesised by the projection when the model emits the
  // `[session-title] X` marker on the first line of its first
  // response. The TUI updates the OSC 0 terminal title and persists
  // the value to the session JSONL.
  | { type: "session_title"; title: string };

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

/**
 * Typed error information for tool failures. Used by the agent loop
 * to decide retry/abort/fallback behaviour.
 */
export type ToolErrorKind =
  | 'refusal'         // tool returned a refusal (user input rejected)
  | 'timeout'         // tool timed out
  | 'permission'      // permission denied
  | 'malformed_input' // input failed validation
  | 'tool_not_found'  // tool name not in registry
  | 'aborted'         // ctx.signal triggered abort
  | 'rate_limit'      // upstream rate limited
  | 'network'         // network error (DNS, refused conn, etc.)
  | 'internal'        // bug in our code; thrown exception caught by executor
  | 'external';       // unknown error from a v1 tool's content string

export interface ToolError {
  kind: ToolErrorKind;
  message: string;
  retryable: boolean;
  fatal_to_loop: boolean;
  cause?: unknown;
}

/**
 * Discriminant union for tool results. The `ok` field is the discriminant.
 * `content` is always present (human-readable string for the provider's
 * tool_result message). `isError` is a derived alias of `!ok` for legacy
 * consumers; new code should use `ok` instead.
 */
export type ToolControlSignal =
  | { signal: "question"; question: string; options?: readonly string[] }
  | { signal: "doom_loop"; reason?: string };

export type ToolResultBase = {
  content: string;
  metadata?: Record<string, unknown>;
  signal?: ToolControlSignal;
  durationMs?: number;
};

export type ToolResult<T = unknown> =
  | (ToolResultBase & {
      isError: false;
      ok?: true;
      value?: T;
      data?: T;
    })
  | (ToolResultBase & {
      isError: true;
      ok?: false;
      error?: ToolError;
      data?: unknown;
    });

/**
 * Type guard: narrows ToolResult to its error branch.
 */
export function isToolError<T>(
  r: ToolResult<T>,
): r is Extract<ToolResult<T>, { isError: true }> {
  return r.isError === true;
}

/**
 * Type guard: narrows ToolResult to its success branch.
 */
export function isToolOk<T>(
  r: ToolResult<T>,
): r is Extract<ToolResult<T>, { isError: false }> {
  return r.isError === false;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface StreamRequest {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  thinking?: "off" | "low" | "medium" | "high";
  signal?: AbortSignal;
}

export interface ImageGenRequest {
  prompt: string;
  model?: string;
  width?: number;
  height?: number;
  seed?: number;
  steps?: number;
}

export interface ImageGenResult {
  base64: string;
  mimeType: string;
  model: string;
}

export interface Provider {
  readonly id: string;
  supportsTools(modelId: string): boolean;
  supportsThinking(modelId: string): boolean;
  stream(req: StreamRequest): AsyncIterable<AgentEvent>;
  generateImage?(
    req: ImageGenRequest,
    signal?: AbortSignal,
  ): Promise<ImageGenResult>;
}

export interface ToolPermissionDecision {
  allowed: boolean;
  reason: string;
  requiresApproval: boolean;
}

export interface ToolExecutionApproval {
  /** One-shot internal grant produced by the agent loop after user approval. */
  permissionApproved?: boolean;
}

export interface ToolExecutor {
  checkPermission?(call: ToolCall): ToolPermissionDecision;
  execute(call: ToolCall, signal: AbortSignal, approval?: ToolExecutionApproval): Promise<ToolResult>;
}

export type QuestionHandler = (
  question: string,
  options: readonly string[],
  signal: AbortSignal,
) => Promise<string | null>;

/**
 * Unified approval outcome. `approve_once`/`deny_once` apply to one call
 * only and are never cached; `approve_session`/`deny_always` apply for the
 * lifetime of the in-memory session only. Legacy `approve`/`deny` aliases
 * are accepted for existing callers and behave like one-shot answers.
 */
export type ApprovalDecision =
  | "approve"
  | "deny"
  | "approve_once"
  | "approve_session"
  | "deny_once"
  | "deny_always";

export function isApprovalGrant(decision: unknown): boolean {
  return (
    decision === "approve" ||
    decision === "approve_once" ||
    decision === "approve_session"
  );
}

export interface ApprovalBus {
  request(req: {
    id: string;
    tool: string;
    summary: string;
    diff?: string;
    /**
     * Exact tool input. A quorum-backed prompt binds its approval record to
     * this payload (RFC 8785 JCS digest), so it must be the input the tool
     * will actually run with.
     */
    input?: unknown;
    /** Aborts the pending approval when the calling turn is aborted. */
    signal?: AbortSignal;
  }): Promise<ApprovalDecision>;
  requiresApproval(toolName: string, input: unknown): boolean;
  canPrompt?(): boolean;
}

export interface ErrorClassifier {
  classify(err: unknown, provider: string, model: string): ClassifiedError;
}

export interface ClassifiedError {
  retryable: boolean;
  backoffMs?: number;
  shouldFallback: boolean;
  reason: string;
  userMessage?: string;
}

export interface AgentHooks {
  beforeTurn?: (
    turnIndex: number,
    messages: Message[],
  ) => Promise<"continue" | "abort">;
  beforeToolCall?: (
    call: ToolCall,
  ) => Promise<
    | { block: true; reason: string }
    | { block: false; replaceInput?: unknown }
    | undefined
  >;
  afterToolCall?: (call: ToolCall, result: ToolResult) => Promise<ToolResult>;
  afterTurn?: (turnIndex: number, usage: UsageTotal) => Promise<void>;
}

export type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  [key: string]: unknown;
};

/** One output-anomaly guard decision recorded during a run. */
export interface OutputAnomalyRecord {
  turnIndex: number;
  attempt: number;
  tag: string;
  action: "accept" | "retry" | "rebuild" | "strip" | "placeholder";
  retry: boolean;
  sanitized: boolean;
  stopReason: StopReason;
  fingerprint?: string;
}

export interface AgentResult {
  messages: Message[];
  usage: UsageTotal;
  stopReason: StopReason;
  turnCount: number;
  sessionId: string;
  /** Output-anomaly guard decisions taken during the run, in order. */
  outputAnomalies?: OutputAnomalyRecord[];
  /** Number of model steps executed (matches turnCount for a single run). */
  stepCount?: number;
  /** Number of tool calls executed during the run. */
  toolCallCount?: number;
  /** Checkpoint persisted when the run stopped on a loop or cap. */
  checkpoint?: LoopCheckpoint;
  /** Human-escalation artifact emitted when stalled or at a cap. */
  escalation?: EscalationArtifact;
  /** Structured reason for a loop or budget stop. */
  stopDetail?: {
    cap?: BudgetCapKind;
    loopPattern?: LoopPattern;
    trigger?: string;
    reason?: string;
  };
  /** Present when stopReason === "budget": the cap that killed the run. */
  budgetExceeded?: {
    kind: string;
    cap: string;
    limit: number;
    used: number;
    phase: string;
    message: string;
  };
}

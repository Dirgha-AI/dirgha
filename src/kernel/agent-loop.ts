/**
 * Agent loop: ReAct with optional plan-then-execute.
 *
 * The loop is the sole caller of Provider.stream and the sole caller of
 * ToolExecutor.execute. All layering conventions are enforced here:
 *
 *   1. Every tool call passes through the ApprovalBus seam.
 *   2. Every event flows through the EventStream (no side-channels).
 *   3. Errors from providers are classified by the injected ErrorClassifier
 *      before any retry decision; there is no string matching.
 *   4. Context transform (compaction, skill injection) is invoked once per
 *      turn before the provider call, never mid-stream.
 */

import type {
  Message,
  AgentEvent,
  AgentResult,
  ToolCall,
  ToolResult,
  ToolControlSignal,
  QuestionHandler,
  ToolDefinition,
  UsageTotal,
  StopReason,
  Provider,
  ToolExecutor,
  ToolPermissionDecision,
  ApprovalBus,
  ApprovalDecision,
  ErrorClassifier,
  AgentHooks,
  LoopPattern,
  LoopBudget,
  LoopCheckpoint,
  EscalationArtifact,
  LoopProgress,
  BudgetCapKind,
  OutputAnomalyRecord,
} from "./types.js";
import { isApprovalGrant } from "./types.js";
import {
  createOutputGuardHandler,
  hasResumeHeadroom,
  keepThinkingAssistant,
  mergeResumedAssistant,
  stripThinkingForRequest,
  type OutputGuardDecision,
} from "./output-guard.js";
import type { EventStream } from "./event-stream.js";
import type { Session, SessionEntry } from "../context/session.js";
import {
  normaliseContextTransformResult,
  replaceHistory,
  type ContextTransformOptions,
  type ContextTransformResult,
} from "./context-transform.js";
import { assembleTurn, extractToolUses, appendToolResults } from "./message.js";
import { resolveModelForDispatch } from "../providers/dispatch.js";
import { ProviderError } from "../providers/iface.js";
import {
  recordFailover,
} from "../intelligence/failover-chain.js";
import { recordRequest, recordRateLimit } from "../providers/health.js";
import {
  recordSuccess as recordHealthSuccess,
  recordFailure as recordHealthFailure,
  isBlacklisted,
} from "../intelligence/health-monitor.js";
import { flushAuditEntries } from "../telemetry/gateway-push.js";
import { raceSignals } from "./abort-utils.js";
import { isJsonParseFailure } from "../utils/json-repair.js";
import {
  StableLoopGuard,
  resolveLoopGuardConfig,
  type LoopGuardConfig,
} from '../subagents/loop-guard.js';
import { createSystemRuntime, type RunRuntime } from "./runtime.js";
import { appendAudit } from "../audit/writer.js";
import { taskTurnNotices } from "../context/tasks.js";
import {
  RepeatGuard,
  resolveRepeatGuardMode,
  type RepeatGuardMode,
} from "./repeat-guard.js";
import {
  RunBudget,
  isSandboxTool,
  type BudgetViolation,
  type RunBudgetCaps,
} from "../observability/budget.js";
import type { SpanHandle, Tracer } from "../observability/tracer.js";
import type { CostLedger } from "../observability/ledger.js";
import { resolveRoleModel, type AgentRole, type RoleModelMap } from "../intelligence/role-models.js";
import { estimateStepCost } from "../intelligence/cost-ledger.js";
import {
  messageText,
  type ProgressLedgerTracker,
  type TurnObservation,
} from "../context/progress-ledger.js";

export const SESSION_WRITE_DRAIN_MS = 2000;

export interface AgentLoopConfig {
  sessionId: string;
  model: string;
  messages: Message[];
  tools: ToolDefinition[];
  maxTurns: number;
  provider: Provider;
  toolExecutor: ToolExecutor;
  events: EventStream;
  approvalBus?: ApprovalBus;
  askQuestion?: QuestionHandler;
  errorClassifier?: ErrorClassifier;
  hooks?: AgentHooks;
  contextTransform?: (
    messages: Message[],
    opts?: ContextTransformOptions,
  ) => Promise<ContextTransformResult>;
  toolConcurrency?: "serial" | "parallel";
  signal?: AbortSignal;
  /**
   * When true, every approval-required tool call is auto-granted
   * without going through the ApprovalBus. Set by `dirgha --yolo` or
   * by the YOLO mode preamble. The ApprovalBus is otherwise the
   * canonical gate for risky operations (writes outside cwd, shell,
   * git mutations, etc.).
   */
  autoApprove?: boolean;
  costCalculator?: (input: number, output: number, cached: number) => number;
  /**
   * Maximum milliseconds to wait for the provider to begin streaming a
   * response (TTFB timeout). Defaults to 180_000 (3 min). If the provider
   * doesn't send the first event within this window, the turn is retried
   * (up to the per-reason retry cap for "timeout"). Set to 0 for no limit.
   */
  /** Reasoning effort passed to the provider (`--reasoning`). */
  thinking?: "off" | "low" | "medium" | "high";
  streamTtfbTimeoutMs?: number;
  /**
   * Maximum milliseconds for the entire model stream per turn, from first
   * byte to completion. Defaults to 300_000 (5 min). Protects against
   * provider hangs that never send a terminal event. Set to 0 for no limit.
   */
  streamTimeoutMs?: number;
  /**
   * Cross-turn repeat guard mode. Defaults to "enforce"; `DIRGHA_REPEAT_GUARD`
   * (`off` | `observe`) overrides the default when this is unset.
   */
  repeatGuard?: RepeatGuardMode | boolean;
  /**
   * Background shell completion notices drained at the start of each turn
   * (state projection: terminal && !delivered && !consumed). The caller
   * wires the per-session shell registry.
   */
  drainBackgroundShellNotifications?: () => string[];
  /**
   * Background subagent reports drained at the start of each turn (A-06).
   * The caller wires the per-session report inbox.
   */
  drainSubagentReports?: () => string[];
  /** Token limit for the model's context window. Defaults to 128_000. Used for proactive compaction before the limit is hit. */
  contextLimit?: number;
  /**
   * Hard per-tool-call timeout in milliseconds. Defaults to 600_000 (10 min),
   * matching the shell tool's default. A call carrying an explicit numeric
   * `timeoutMs` input gets that value plus a 10 s grace, never less than this
   * default, so an explicit timeout is honoured rather than clamped down.
   */
  toolTimeoutMs?: number;
  /** Disable the assistant output-anomaly guard (default: enabled). */
  outputGuard?: boolean;
  /** Optional loop detector — checked before each turn; abort if looping. */
  loopDetector?: {
    track(turn: { toolCalls?: Array<{ name: string; args?: unknown }>; message?: Message }): void;
    isLoopDetected(): boolean;
    reason(): string | null;
  };
  /**
   * Threshold overrides for the built-in loop guard. Defaults detect 5
   * identical tool calls, 2 identical refusals/errors, 3 stagnant turns, and
   * 3 consecutive turns without a successful tool call.
   */
  loopGuard?: Partial<LoopGuardConfig>;
  /** Injectable clock (ms since epoch) for deterministic time caps. */
  clock?: () => number;
  /** Optional sink invoked with the escalation artifact after it is emitted. */
  onEscalation?: (artifact: EscalationArtifact) => void | Promise<void>;
  /**
   * Ordered list of fallback models for autonomous sessions. When the
   * primary model returns a "model_not_found" or "deprecated" error,
   * the agent loop advances through this list — building a new provider
   * for each entry via `providerFactory` — instead of silently
   * rewriting the model ID. The user explicitly declares their fallback
   * preferences in their config.
   */
  fallbackModels?: Array<{ model: string }>;
  /**
   * Factory for constructing a new Provider instance for a given model
   * ID. Required when `fallbackModels` is set — the agent loop calls it
   * to build a provider for each fallback entry it activates during
   * error recovery.
   */
  providerFactory?: (modelId: string) => Provider;
  /**
   * Optional per-role models (planner/writer/reviewer). The agent loop runs
   * the writer role; an absent role entry falls back to `model`. Requires
   * `providerFactory` when a role resolves to a different model.
   */
  roleModels?: RoleModelMap;
  /** Role this loop executes. Defaults to "writer". */
  role?: AgentRole;
  /**
   * Optional session for per-turn crash-safe checkpointing. When provided,
   * each assistant message and each batch of tool results is appended to the
   * session immediately after it is produced, rather than waiting for the
   * caller to flush everything at the end of runAgentLoop.
   */
  session?: Session;
  /**
   * Injectable clock and RNG. Defaults to the wall clock. Replay and eval
   * fixtures pass a deterministic runtime so timestamps, turn ids and
   * durations are byte-identical across runs.
   */
  runtime?: RunRuntime;
  /** Per-run hard budget caps. Checked before every provider and tool call. */
  budget?: RunBudgetCaps;
  /** Optional offline OTel-compatible span tracer. Omitted = no spans. */
  tracer?: Tracer;
  /** Optional per-run/per-session cost ledger. */
  ledger?: CostLedger;
  /** Optional run id for ledger/audit correlation. Defaults to sessionId. */
  runId?: string;
  /** Optional audit sink for budget escalation entries. */
  auditSink?: (entry: {
    ts: string;
    kind: string;
    actor?: string;
    summary?: string;
    [key: string]: unknown;
  }) => void | Promise<void>;
  /** Extra tool names treated as sandboxed for sandbox budget caps. */
  sandboxToolNames?: readonly string[];
  /**
   * Optional anchored progress ledger tracker. When provided, the loop
   * deterministically records goal/constraints from user messages,
   * decisions/next-step/open-questions from assistant text, and file
   * artifacts from tool results into `progress.json`.
   */
  progressLedger?: ProgressLedgerTracker;
}

function toolControlSignal(result: ToolResult): ToolControlSignal | undefined {
  const direct = result.signal;
  const metadata = result.metadata;
  const kind = direct?.signal ?? metadata?.signal;
  if (kind === "question") {
    const question = direct?.signal === "question" ? direct.question : metadata?.question;
    if (typeof question !== "string" || question.trim().length === 0) return undefined;
    const rawOptions = direct?.signal === "question" ? direct.options : metadata?.options;
    const options = Array.isArray(rawOptions)
      ? rawOptions.filter((option): option is string => typeof option === "string")
      : [];
    return { signal: "question", question, options };
  }
  if (kind === "doom_loop") {
    const reason = direct?.signal === "doom_loop" ? direct.reason : metadata?.reason;
    return {
      signal: "doom_loop",
      ...(typeof reason === "string" && reason.trim().length > 0 ? { reason } : {}),
    };
  }
  return undefined;
}

// ── History repair helpers ────────────────────────────────────────────────────
//
// Structural 400s (bad message sequence) cannot be fixed by retrying with the
// same history. These helpers implement progressive in-place repair so the
// session never dies from a malformed history.
//
// Call order on a 400:
//   Level 0 → 1: _sanitizeHistory + first pass                  (targeted structural fixes)
//   Level 1 → 2: _sanitizeHistory + _stripOrphanedToolResults   (orphan cleanup, free)
//   Level 2 → 3: _stripAllToolTurns                             (remove all tool context)
//   Level 3 → 4: truncate to last 6 messages + system
//   Level 4+    : fall through to hard error

/** General structural sanitizer — fixes all message-sequence issues. */
function _sanitizeHistory(messages: Message[]): Message[] {
  return _hardenHistory(messages);
}

/**
 * Multi-pass history hardening (5 passes, matching Gemini CLI production patterns).
 *
 * Pass 1 — Coalesce: merge adjacent same-role messages, drop empty content.
 * Pass 2 — Tool pairing: inject sentinel tool_results for orphaned tool_use blocks.
 * Pass 3 — Role constraints: history must start with "user"; prepend synthetic if not.
 * Pass 4 — Strip orphaned tool_results (calls _stripOrphanedToolResults).
 * Pass 5 — Drop empty messages (covered in Pass 1 coalesce).
 */
function _hardenHistory(messages: Message[]): Message[] {
  // ── Pass 1: Coalesce ─────────────────────────────────────────────────────────
  const pass1: Message[] = [];
  for (const msg of messages) {
    // Drop empty content (Pass 1 + Pass 5)
    if (Array.isArray(msg.content) && msg.content.length === 0) continue;
    if (typeof msg.content === "string" && msg.content.trim() === "") continue;

    const prev = pass1[pass1.length - 1];
    // Collapse consecutive same-role messages (merge content, skip system)
    if (prev && prev.role === msg.role && msg.role !== "system") {
      if (typeof prev.content === "string" && typeof msg.content === "string") {
        prev.content = prev.content + "\n" + msg.content;
      } else {
        const pc: import("./types.js").ContentPart[] =
          typeof prev.content === "string"
            ? [{ type: "text", text: prev.content }]
            : [...prev.content];
        const mc: import("./types.js").ContentPart[] =
          typeof msg.content === "string"
            ? [{ type: "text", text: msg.content }]
            : msg.content;
        prev.content = [...pc, ...mc];
      }
      continue;
    }

    pass1.push({
      ...msg,
      content: Array.isArray(msg.content) ? [...msg.content] : msg.content,
    });
  }

  // ── Pass 2: Tool pairing ─────────────────────────────────────────────────────
  // For every assistant message with tool_use parts, ensure the following user
  // message has matching tool_result parts. Missing results get a sentinel.
  const pass2: Message[] = [];
  for (let i = 0; i < pass1.length; i++) {
    const msg = pass1[i];
    pass2.push(msg);

    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const toolUses = msg.content.filter((p) => p.type === "tool_use") as Array<{
      type: "tool_use";
      id: string;
    }>;
    if (toolUses.length === 0) continue;

    const next = pass1[i + 1];
    const nextContent =
      next?.role === "user" && Array.isArray(next.content) ? next.content : [];
    const existingResultIds = new Set(
      nextContent
        .filter((p) => p.type === "tool_result")
        .map(
          (p) =>
            (p as { type: "tool_result"; toolUseId: string }).toolUseId,
        ),
    );

    // Find tool_use IDs that have no matching result
    const missingIds = toolUses
      .map((tu) => tu.id)
      .filter((id) => !existingResultIds.has(id));

    if (missingIds.length === 0) continue;

    const sentinelParts = missingIds.map((id) => ({
      type: "tool_result" as const,
      toolUseId: id,
      content:
        "[System: tool result lost due to context management]",
      isError: true as const,
    }));

    if (next?.role === "user") {
      // Merge sentinels into the existing user message regardless of whether
      // its content is a string or array. Converting string → array is valid
      // API format and prevents two consecutive user messages (which cause 400).
      const existingParts: import("./types.js").ContentPart[] =
        typeof next.content === "string"
          ? [{ type: "text" as const, text: next.content }]
          : Array.isArray(next.content)
            ? [...next.content]
            : [];
      pass1[i + 1] = {
        ...next,
        content: [...sentinelParts, ...existingParts],
      };
    } else {
      // No following user message at all — inject a synthetic one
      const syntheticUser: Message = {
        role: "user",
        content: sentinelParts,
      };
      pass2.push(syntheticUser);
    }
  }

  // ── Pass 2b: Re-coalesce after sentinel injection ─────────────────────────
  // A second coalesce pass catches any consecutive user messages that may
  // survive Pass 2 injection in edge cases.
  const pass2b: Message[] = [];
  for (const msg of pass2) {
    if (Array.isArray(msg.content) && msg.content.length === 0) continue;
    if (typeof msg.content === "string" && msg.content.trim() === "") continue;
    const prev = pass2b[pass2b.length - 1];
    if (prev && prev.role === msg.role && msg.role !== "system") {
      const pc: import("./types.js").ContentPart[] =
        typeof prev.content === "string"
          ? [{ type: "text", text: prev.content }]
          : [...prev.content];
      const mc: import("./types.js").ContentPart[] =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : msg.content;
      prev.content = [...pc, ...mc];
      continue;
    }
    pass2b.push({ ...msg, content: Array.isArray(msg.content) ? [...msg.content] : msg.content });
  }

  // ── Pass 3: Role constraints ─────────────────────────────────────────────────
  // History must start with "user". If first non-system message is "assistant",
  // prepend a synthetic user message.
  const firstNonSystem = pass2b.findIndex((m) => m.role !== "system");
  if (firstNonSystem !== -1 && pass2b[firstNonSystem].role === "assistant") {
    pass2b.splice(firstNonSystem, 0, {
      role: "user" as const,
      content: "[System: conversation resumed]",
    });
  }

  // ── Pass 4: Strip orphaned tool_results ──────────────────────────────────────
  const pass4 = _stripOrphanedToolResults(pass2b);

  // ── Pass 5: Drop remaining empty messages (safety net) ───────────────────────
  return pass4.filter((m) => {
    if (Array.isArray(m.content) && m.content.length === 0) return false;
    if (typeof m.content === "string" && m.content.trim() === "") return false;
    return true;
  });
}

/** Nuclear fallback: remove all tool_use/tool_result content, keep text/thinking. */
function _stripAllToolTurns(messages: Message[]): Message[] {
  const stripped = messages
    .map((msg): Message | null => {
      if (typeof msg.content === "string") return msg;
      if (msg.role === "user") {
        const nonTool = msg.content.filter((p) => p.type !== "tool_result");
        if (nonTool.length === 0) return null;
        return { ...msg, content: nonTool };
      }
      if (msg.role === "assistant") {
        const nonTool = msg.content.filter((p) => p.type !== "tool_use");
        if (nonTool.length === 0) return null;
        return { ...msg, content: nonTool };
      }
      return msg;
    })
    .filter((m): m is Message => m !== null);
  return _sanitizeHistory(stripped);
}

/**
 * Remove orphaned tool_result parts from user messages.
 * For messages whose content is entirely tool_result parts, the message is
 * dropped if the immediately preceding assistant message does not contain a
 * matching tool_use (same id). For mixed-content messages (some tool_result,
 * some other parts), only the orphaned tool_result parts are removed; the
 * remaining parts are kept. If after filtering the content becomes empty,
 * the message is dropped.
 * contextTransform (compaction/summarization) can produce these by collapsing
 * assistant turns that called tools, leaving the result messages orphaned.
 * Sending orphaned tool_result messages triggers HTTP 400 from the provider.
 */
function _stripOrphanedToolResults(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const msg of messages) {
    if (
      msg.role === "user" &&
      Array.isArray(msg.content) &&
      msg.content.length > 0
    ) {
      const toolResultParts = msg.content.filter(
        (p) => (p as { type: string }).type === "tool_result"
      );
      const nonToolParts = msg.content.filter(
        (p) => (p as { type: string }).type !== "tool_result"
      );
      if (toolResultParts.length === 0) {
        // No tool_result parts — keep as is
        out.push(msg);
      } else if (nonToolParts.length === 0) {
        // Pure tool_result message: check that at least one tool_result
        // has a matching tool_use id in the most recent assistant with
        // tool_use parts. Walk backwards through `out` (the already-
        // stripped projection) so compaction-dropped assistants are
        // correctly recognised as missing.
        const matchingToolUseIds = new Set<string>();
        for (let j = out.length - 1; j >= 0; j -= 1) {
          const candidate = out[j];
          if (candidate.role === "assistant" && Array.isArray(candidate.content)) {
            for (const part of candidate.content) {
              const p = part as { type: string; id?: string };
              if (p.type === "tool_use" && typeof p.id === "string") {
                matchingToolUseIds.add(p.id);
              }
            }
            if (matchingToolUseIds.size > 0) break;
          }
        }
        const hasMatchingResult = msg.content.some((p) => {
          const tr = p as { type: string; toolUseId?: string };
          return tr.type === "tool_result" && typeof tr.toolUseId === "string" && matchingToolUseIds.has(tr.toolUseId);
        });
        if (hasMatchingResult) {
          out.push(msg);
        }
        // else: drop orphan — no matching tool_use id found in prior out
      } else {
        // Mixed content: filter out orphaned tool_result parts
        const prev = out[out.length - 1];
        const matchingToolUseIds = new Set<string>();
        if (
          prev?.role === "assistant" &&
          Array.isArray(prev.content)
        ) {
          for (const part of prev.content) {
            const p = part as { type: string; id?: string };
            if (p.type === "tool_use" && p.id) {
              matchingToolUseIds.add(p.id);
            }
          }
        }
        const newContent = msg.content.filter((p) => {
          const part = p as { type: string; toolUseId?: string };
          if (part.type !== "tool_result") return true;
          return part.toolUseId != null && matchingToolUseIds.has(part.toolUseId);
        });
        if (newContent.length > 0) {
          out.push({ ...msg, content: newContent });
        }
        // else: drop if nothing remains
      }
    } else {
      out.push(msg);
    }
  }
  return out;
}

/**
 * Last-resort recovery when all messages were stripped as orphaned.
 * Returns the minimum valid context: system messages + last user text message.
 * Never returns an empty array.
 */
function _recoverMinimalContext(history: Message[]): Message[] {
  const sys = history.filter((m) => m.role === "system");
  // Find last user message that has actual text content (not just tool_results)
  const lastTextUser = [...history].reverse().find(
    (m) =>
      m.role === "user" &&
      (typeof m.content === "string"
        ? m.content.trim().length > 0
        : (m.content as import("./types.js").ContentPart[]).some(
            (p) => p.type === "text" && (p as { type: "text"; text: string }).text.trim().length > 0,
          )),
  );
  if (lastTextUser) return [...sys, lastTextUser];
  // Return only system messages; caller must handle the case of no user message.
  return sys.length > 0 ? sys : [];
}

export async function runAgentLoop(cfg: AgentLoopConfig): Promise<AgentResult> {
  const events = cfg.events;
  const runtime = cfg.runtime ?? createSystemRuntime();
  const history: Message[] = [...cfg.messages];
  // The loop and its callers share `history` by reference (it is never
  // reassigned). When a context transform compacts, the replacement view is
  // adopted here so every later turn of this run starts from the summary
  // instead of re-summarising the same prefix.
  const snapshotHistory = async (): Promise<void> => {
    if (!cfg.session || typeof cfg.session.writeSnapshot !== "function") return;
    try {
      await cfg.session.writeSnapshot(history);
    } catch {
      /* the snapshot is best-effort; the adopted view still applies */
    }
  };
  const adoptCompactedHistory = async (next: Message[]): Promise<void> => {
    replaceHistory(history, next);
    await snapshotHistory();
  };
  // The loop is the single writer of assistant and tool-result messages.
  // Keep every in-flight append so a short run cannot return (or exit) before
  // its final message has reached the session log.
  const pendingSessionWrites = new Set<Promise<void>>();
  const persistMessage = (entry: SessionEntry): void => {
    if (!cfg.session) return;
    const pending = cfg.session
      .append(entry)
      .catch(() => {
        /* session persistence is best-effort */
      })
      .finally(() => {
        pendingSessionWrites.delete(pending);
      });
    pendingSessionWrites.add(pending);
  };
  const flushSessionWrites = async (): Promise<void> => {
    if (pendingSessionWrites.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...pendingSessionWrites]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SESSION_WRITE_DRAIN_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const totals: UsageTotal = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
  };
  const loopController = new AbortController();
  const signal = cfg.signal ?? loopController.signal;
  cfg.signal = signal;
  const maxTurns = Math.max(1, Math.min(1000, cfg.maxTurns));
  const clock = cfg.clock ?? (() => Date.now());
  const loopStartedAt = clock();
  const runId = cfg.runId ?? cfg.sessionId;
  const budget = cfg.budget ? new RunBudget(cfg.budget) : null;
  let budgetViolation: BudgetViolation | null = null;
  const tracer = cfg.tracer;
  const runSpan: SpanHandle | undefined = tracer?.startSpan("dirgha.run", {
    kind: "SPAN_KIND_INTERNAL",
    attributes: {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.system": cfg.provider.id,
      "gen_ai.request.model": cfg.model,
      "dirgha.session.id": cfg.sessionId,
      "dirgha.run.id": runId,
    },
  });
  const loopRole: AgentRole = cfg.role ?? "writer";
  const baseModel = cfg.model;
  const roleResolution = resolveRoleModel(cfg.roleModels, baseModel, loopRole);
  let activeModel = roleResolution.model;
  let activeProvider = cfg.provider;
  if (roleResolution.source === "role" && roleResolution.model !== baseModel) {
    if (cfg.providerFactory) {
      activeProvider = cfg.providerFactory(roleResolution.model);
    } else {
      // Honest fallback: without a provider factory we cannot route the
      // role-specific model, so keep the base model and surface the issue.
      events.emit({
        type: "error",
        message: `Role model for ${loopRole} (${roleResolution.model}) ignored: providerFactory is not configured`,
        reason: "role_model_provider_unavailable",
        retryable: false,
      });
      activeModel = baseModel;
      activeProvider = cfg.provider;
    }
  }
  let stopReason: StopReason = "end_turn";
  let turnCount = 0;
  let stepCount = 0;
  let toolCallCount = 0;
  let retriesForTurn = 0;
  let _compactedThisTurn = false; // guards against infinite compact→retry→compact loops
  // One post-400 overflow recovery per turn. A second context-length 400
  // after compaction must surface an honest error, never retry again.
  let _overflowRetried = false;
  let _lastCompactionTurnIndex = -Infinity;
  let _historyRepairLevel = 0;   // 0=clean, 1=sanitized, 2=tool-stripped, 3=truncated
  let _fallbackIndex = 0;        // index into cfg.fallbackModels for autonomous failover
  let finalCheckpoint: LoopCheckpoint | undefined;
  let finalEscalation: EscalationArtifact | undefined;
  let stopDetail: AgentResult["stopDetail"];
  const loopBudget: LoopBudget = cfg.budget ?? {};
  const finiteCap = (value: number | undefined): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  const caps = {
    maxTokens: finiteCap(loopBudget.maxTokens),
    maxInputTokens: finiteCap(loopBudget.maxInputTokens),
    maxOutputTokens: finiteCap(loopBudget.maxOutputTokens),
    maxCostUsd: finiteCap(loopBudget.maxCostUsd),
    maxSteps: finiteCap(loopBudget.maxSteps),
    maxToolCalls: finiteCap(loopBudget.maxToolCalls),
    maxWallClockMs: finiteCap(loopBudget.maxWallClockMs),
  };
  // Unified loop guard observes every (call, result) pair. Replaces the
  // previous dual mechanism of REFUSAL_ABORT_THRESHOLD + content-prefix
  // dedupe. The guard tracks repeated tool calls, identical refusals,
  // identical error text, identical refusal content, output stagnation,
  // and consecutive no-progress turns. Thresholds are configurable via
  // cfg.loopGuard for callers that need a tighter or looser N; the
  // built-in defaults live in DEFAULT_LOOP_GUARD_CONFIG.
  const _localLoopGuard = new StableLoopGuard(
    resolveLoopGuardConfig(cfg.loopGuard),
  );
  const repeatGuard = new RepeatGuard(
    { mode: resolveRepeatGuardMode(cfg.repeatGuard) },
    (event) => {
      const auditEntry = {
        ts: new Date(clock()).toISOString(),
        kind: "repeat_guard",
        actor: cfg.sessionId,
        ...event,
        summary: `${event.action} ${event.rule}: ${event.summary}`,
      };
      void Promise.resolve(
        cfg.auditSink ? cfg.auditSink(auditEntry) : appendAudit(auditEntry),
      ).catch(() => {
        /* audit writes must never break the loop */
      });
    },
  );
  const makeProgress = (): LoopProgress => ({
    turnCount,
    stepCount,
    toolCallCount,
    messageCount: history.length,
    usage: { ...totals },
  });
  const checkBudget = ():
    | { cap: BudgetCapKind; limit: number; actual: number; message: string }
    | undefined => {
    const totalTokens = totals.inputTokens + totals.outputTokens;
    if (caps.maxTokens !== undefined && totalTokens >= caps.maxTokens) {
      return {
        cap: "tokens",
        limit: caps.maxTokens,
        actual: totalTokens,
        message: `token budget reached (${totalTokens}/${caps.maxTokens})`,
      };
    }
    if (caps.maxInputTokens !== undefined && totals.inputTokens >= caps.maxInputTokens) {
      return {
        cap: "input_tokens",
        limit: caps.maxInputTokens,
        actual: totals.inputTokens,
        message: `input-token budget reached (${totals.inputTokens}/${caps.maxInputTokens})`,
      };
    }
    if (caps.maxOutputTokens !== undefined && totals.outputTokens >= caps.maxOutputTokens) {
      return {
        cap: "output_tokens",
        limit: caps.maxOutputTokens,
        actual: totals.outputTokens,
        message: `output-token budget reached (${totals.outputTokens}/${caps.maxOutputTokens})`,
      };
    }
    if (caps.maxCostUsd !== undefined && totals.costUsd >= caps.maxCostUsd) {
      return {
        cap: "cost",
        limit: caps.maxCostUsd,
        actual: totals.costUsd,
        message: `cost budget reached ($${totals.costUsd.toFixed(4)}/$${caps.maxCostUsd.toFixed(4)})`,
      };
    }
    const elapsed = Math.max(0, clock() - loopStartedAt);
    if (caps.maxWallClockMs !== undefined && elapsed >= caps.maxWallClockMs) {
      return {
        cap: "time",
        limit: caps.maxWallClockMs,
        actual: elapsed,
        message: `time budget reached (${elapsed}ms/${caps.maxWallClockMs}ms)`,
      };
    }
    if (caps.maxSteps !== undefined && stepCount >= caps.maxSteps) {
      return {
        cap: "steps",
        limit: caps.maxSteps,
        actual: stepCount,
        message: `step budget reached (${stepCount}/${caps.maxSteps})`,
      };
    }
    if (caps.maxToolCalls !== undefined && toolCallCount >= caps.maxToolCalls) {
      return {
        cap: "tool_calls",
        limit: caps.maxToolCalls,
        actual: toolCallCount,
        message: `tool-call budget reached (${toolCallCount}/${caps.maxToolCalls})`,
      };
    }
    return undefined;
  };
  const persistCheckpoint = async (
    reason: string,
    trigger: string,
    detail: string,
  ): Promise<LoopCheckpoint> => {
    const createdAt = new Date(clock()).toISOString();
    const checkpointId = `loop-${cfg.sessionId}-t${turnCount}-s${stepCount}-c${toolCallCount}`;
    const checkpoint: LoopCheckpoint = {
      schema: "dirgha.goal-checkpoint/1",
      checkpointId,
      sessionId: cfg.sessionId,
      createdAt,
      reason,
      trigger,
      detail,
      resumable: true,
      progress: makeProgress(),
    };
    if (cfg.session) {
      try {
        await cfg.session.append({
          type: "system",
          ts: createdAt,
          event: "goal_checkpoint",
          data: { ...checkpoint },
        });
        await cfg.session.writeSnapshot(history);
      } catch {
        /* checkpoint persistence is best-effort */
      }
    }
    events.emit({
      type: "checkpoint_saved",
      sessionId: cfg.sessionId,
      checkpointId,
      reason,
      trigger,
      turnCount,
      stepCount,
      toolCallCount,
      messageCount: history.length,
    });
    finalCheckpoint = checkpoint;
    return checkpoint;
  };
  const emitEscalation = async (
    kind: EscalationArtifact["kind"],
    trigger: string,
    detail: string,
    message: string,
    checkpoint: LoopCheckpoint,
  ): Promise<EscalationArtifact> => {
    const createdAt = new Date(clock()).toISOString();
    const artifact: EscalationArtifact = {
      schema: "dirgha.goal-escalation/1",
      id: `esc-${cfg.sessionId}-t${turnCount}-s${stepCount}-c${toolCallCount}`,
      sessionId: cfg.sessionId,
      createdAt,
      kind,
      trigger,
      reason: detail,
      message,
      resumable: true,
      checkpointId: checkpoint.checkpointId,
      progress: makeProgress(),
      resumeHint: `Resume with dirgha resume ${cfg.sessionId} (checkpoint ${checkpoint.checkpointId})`,
    };
    if (cfg.session) {
      try {
        await cfg.session.append({
          type: "system",
          ts: createdAt,
          event: "escalation",
          data: { ...artifact },
        });
      } catch {
        /* escalation persistence is best-effort */
      }
    }
    events.emit({ type: "escalation", sessionId: cfg.sessionId, artifact });
    try {
      await cfg.onEscalation?.(artifact);
    } catch {
      /* escalation sink errors must not mask the stop */
    }
    finalEscalation = artifact;
    return artifact;
  };
  const stopForBudget = async (
    hit: { cap: BudgetCapKind; limit: number; actual: number; message: string },
    turnId?: string,
  ): Promise<void> => {
    stopReason = "budget";
    stopDetail = { cap: hit.cap, trigger: hit.cap, reason: hit.message };
    events.emit({
      type: "budget_exceeded",
      sessionId: cfg.sessionId,
      cap: hit.cap,
      limit: hit.limit,
      actual: hit.actual,
      message: hit.message,
      turnCount,
      stepCount,
      toolCallCount,
    });
    const checkpoint = await persistCheckpoint("budget", hit.cap, hit.message);
    await emitEscalation(
      "cap",
      hit.cap,
      hit.message,
      `Agent loop stopped at ${hit.cap} cap: ${hit.message}`,
      checkpoint,
    );
    if (turnId) events.emit({ type: "turn_end", turnId, stopReason });
  };
  // Bridge the observability budget caps to the goal-loop stop surface so a
  // run that trips a hard cap always records the same stopDetail, checkpoint
  // and escalation artifact as a kernel-level cap stop.
  const stopForViolation = async (
    violation: BudgetViolation,
    turnId?: string,
  ): Promise<void> => {
    const kind = violation.kind as BudgetCapKind;
    await stopForBudget(
      {
        cap: kind,
        limit: violation.limit,
        actual: violation.used,
        message: violation.message,
      },
      turnId,
    );
  };
  const stopForLoop = async (
    pattern: LoopPattern,
    reason: string,
    turnId?: string,
    turnIndex = Math.max(0, turnCount - 1),
  ): Promise<void> => {
    stopReason = "loop";
    stopDetail = { loopPattern: pattern, trigger: pattern, reason };
    events.emit({
      type: "loop_detected",
      sessionId: cfg.sessionId,
      pattern,
      reason,
      turnIndex,
      turnCount,
      stepCount,
      toolCallCount,
    });
    events.emit({
      type: "error",
      message: `[loop] ${reason} — aborting session to prevent infinite loop`,
      reason: "loop",
      retryable: false,
    });
    const kind: EscalationArtifact["kind"] =
      pattern === "output_stagnation" || pattern === "no_progress_turns"
        ? "stall"
        : "loop";
    const checkpoint = await persistCheckpoint("loop", pattern, reason);
    await emitEscalation(
      kind,
      pattern,
      reason,
      `Agent loop ${kind === "stall" ? "stalled" : "stopped"}: ${reason}`,
      checkpoint,
    );
    if (turnId) events.emit({ type: "turn_end", turnId, stopReason });
  };
  const DEFAULT_MAX_RETRIES = 3;
  // Per-reason caps override the default. TTFT timeouts have already
  // waited 90 s — retrying once is sufficient evidence the provider is
  // wedged; burning 3× retries wastes ~4.5 min for no benefit.
  const PER_REASON_MAX_RETRIES: Record<string, number> = {
    timeout: 1,
    rate_limit: 1,
  };

  events.emit({
    type: "agent_start",
    sessionId: cfg.sessionId,
    model: activeModel,
  });

  if (cfg.progressLedger) {
    const lastUser = [...history]
      .reverse()
      .find((m) => m.role === "user" && messageText(m).trim().length > 0);
    if (lastUser) {
      await observeProgress(cfg, {
        turn: 0,
        userText: messageText(lastUser),
      });
    }
  }

  const outputGuardEnabled =
    cfg.outputGuard !== false && process.env.DIRGHA_DISABLE_OUTPUT_GUARD !== "1";
  const outputGuard = outputGuardEnabled ? createOutputGuardHandler() : undefined;
  const outputAnomalies: OutputAnomalyRecord[] = [];

  try {
    turns: for (let turnIndex = 0; turnIndex < maxTurns; turnIndex++) {
      if (signal.aborted) {
        stopReason = "aborted";
        break;
      }

      const preBudgetHit = checkBudget();
      if (preBudgetHit) {
        await stopForBudget(preBudgetHit);
        break;
      }

      if (cfg.hooks?.beforeTurn) {
        try {
          const decision = await cfg.hooks.beforeTurn(turnIndex, history);
          if (decision === "abort") {
            stopReason = "aborted";
            break;
          }
        } catch {
          /* beforeTurn hook errors must not crash the agent loop */
        }
      }

      if (cfg.loopDetector?.isLoopDetected()) {
        const loopReason = cfg.loopDetector.reason() ?? "loop detected";
        const legacyPattern: LoopPattern =
          /stagnation|progress/i.test(loopReason)
            ? "output_stagnation"
            : "repeated_tool_call";
        await stopForLoop(legacyPattern, loopReason);
        break;
      }

      // Background shell completions are a state projection: any terminal task
      // not yet delivered or consumed is announced at this turn boundary, so a
      // missed injection self-heals on the next turn.
      if (cfg.drainBackgroundShellNotifications) {
        let notices: string[] = [];
        try {
          notices = cfg.drainBackgroundShellNotifications();
        } catch {
          /* a failing drain must not break the turn */
        }
        if (notices.length > 0) {
          const noticeMessage: Message = { role: "user", content: notices.join("\n") };
          history.push(noticeMessage);
          persistMessage({
            type: "message",
            ts: runtime.iso(),
            message: noticeMessage,
          });
        }
      }
      if (cfg.drainSubagentReports) {
        let reports: string[] = [];
        try {
          reports = cfg.drainSubagentReports();
        } catch {
          /* a failing drain must not break the turn */
        }
        if (reports.length > 0) {
          const reportMessage: Message = { role: "user", content: reports.join("\n") };
          history.push(reportMessage);
          persistMessage({
            type: "message",
            ts: runtime.iso(),
            message: reportMessage,
          });
        }
      }

      // Throttled task reminders: open tasks idle for 10 turns, the
      // verification nudge after 3 completed tasks, and the all-done reset.
      try {
        const taskNotices = await taskTurnNotices(turnIndex);
        if (taskNotices.length > 0) {
          const taskMessage: Message = { role: "user", content: taskNotices.join("\n") };
          history.push(taskMessage);
          persistMessage({
            type: "message",
            ts: runtime.iso(),
            message: taskMessage,
          });
        }
      } catch {
        /* task reminders must never break the loop */
      }

      // Self-healing: if the model has been blacklisted after too many
      // consecutive failovers, surface the failover so the TUI/caller
      // can prompt the user to switch. If a fallback chain is configured,
      // show the next entry as a suggestion.
      if (turnIndex === 0 && isBlacklisted(activeProvider.id, activeModel)) {
        const nextFb = cfg.fallbackModels?.[_fallbackIndex];
        events.emit({
          type: "error",
          message: `Model "${activeModel}" is blacklisted after repeated failures`,
          reason: "failover",
          retryable: false,
          ...(nextFb ? { failoverModel: nextFb.model } : {}),
        });
      }

      turnCount = turnIndex + 1;
      stepCount += 1;
      const turnId = `t${turnIndex}-${runtime.now().toString(36)}`;
      events.emit({ type: "turn_start", turnId, turnIndex });

      // Reset per-turn: each turn starts with a fresh compaction attempt budget
      _compactedThisTurn = false;

      let messagesForCall: Message[];
      try {
        const transformed = cfg.contextTransform
          ? await cfg.contextTransform(history)
          : history;
        const outcome = normaliseContextTransformResult(transformed);
        messagesForCall = outcome.messages;
        if (outcome.compacted) {
          // The transform replaced older turns with a summary: keep the
          // loop's working history on that view for the rest of the run and
          // skip the proactive pass for this turn (it would compact again).
          _compactedThisTurn = true;
          await adoptCompactedHistory(outcome.history);
        }
      } catch (err) {
        stopReason = "error";
        events.emit({
          type: "error",
          message: `contextTransform failed: ${err instanceof Error ? err.message : String(err)}`,
          retryable: false,
        });
        events.emit({ type: "turn_end", turnId, stopReason });
        break;
      }

      // Full-history scan: remove any orphaned tool_result messages that
      // contextTransform may have introduced mid-history (not just tail).
      messagesForCall = _stripOrphanedToolResults(messagesForCall);
      // Sanitise: run the 5-pass hardener to catch empty assistant messages,
      // orphaned tool_use parts, and other structural issues that compaction
      // can produce (e.g. assistant with content=[] and no tool_calls).
      // This prevents "Invalid assistant message: content or tool_calls must
      // be set" HTTP 400 errors from reaching the provider.
      messagesForCall = _sanitizeHistory(messagesForCall);
      // Guard: _stripOrphanedToolResults can return [] when all messages were orphaned.
      // If so, attempt to recover minimal context. Then check if the context is still
      // missing a user message — if we have only system messages, the conversation
      // cannot proceed.
      if (messagesForCall.length === 0) {
        messagesForCall = _recoverMinimalContext(history);
      }
      const _systemCount = messagesForCall.filter(m => m.role === 'system').length;
      if (messagesForCall.length === 0 || messagesForCall.length === _systemCount) {
        events.emit({
          type: "error",
          message: "Conversation context was lost and could not be recovered. Use /resume <sessionId> or start a new turn.",
          reason: "context_unrecoverable",
          retryable: false,
        });
        stopReason = "error";
        events.emit({ type: "turn_end", turnId, stopReason });
        break;
      }

      // ── Proactive compaction ──────────────────────────────────────────────
      // Fire before the API call when token usage is ≥80% of the context
      // limit — prevents silent degradation when providers don't return an
      // explicit context-length error (e.g. DeepSeek silently truncates).
      const estimateMessageTokens = (m: Message): number => {
        if (typeof m.content === 'string') return Math.ceil(m.content.length / 4);
        if (Array.isArray(m.content)) {
          return Math.ceil(m.content.reduce((s, p) => {
            if ((p as { type: string }).type === 'text') return s + ((p as { text?: string }).text?.length ?? 0);
            if ((p as { type: string }).type === 'tool_use') return s + JSON.stringify((p as { input?: unknown }).input ?? {}).length;
            if ((p as { type: string }).type === 'tool_result') return s + (((p as { content?: string }).content ?? '').length);
            return s + 0;
          }, 0) / 4);
        }
        return 0;
      };
      const historyTokens = history.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
      const _contextLimit = cfg.contextLimit ?? 128_000;
      if (
        _contextLimit > 0 &&
        historyTokens > _contextLimit * 0.8 &&
        cfg.contextTransform &&
        !_compactedThisTurn &&
        turnIndex - _lastCompactionTurnIndex >= 3
      ) {
        _compactedThisTurn = true;
        try {
          const outcome = normaliseContextTransformResult(
            await cfg.contextTransform(history),
          );
          if (outcome.compacted) {
            // Persist a compaction marker so future replays can skip pre-compaction
            // messages. keptFrom is the timestamp of the first message that
            // SURVIVED compaction (or now() if the compacted history is empty).
            // Best-effort: don't block compaction on session write.
            if (cfg.session) {
              const keptFrom = runtime.iso();
              const droppedCount = history.length - outcome.history.length;
              void cfg.session.append({
                type: 'compaction',
                ts: keptFrom,
                keptFrom: { kind: 'ts', ts: keptFrom },
                summary: `auto-compaction at turn ${turnIndex}: dropped ${droppedCount} message(s)`,
                trigger: 'overflow',
                ledger: cfg.progressLedger?.snapshot(),
              });
            }
            // Adopt the compacted view and snapshot it so a later replay
            // continues from the same history the loop now uses.
            await adoptCompactedHistory(outcome.history);
            // Re-run the transform so per-turn injections (skills) apply to
            // the adopted view; the second call cannot compact again because
            // the history just shrank.
            messagesForCall = normaliseContextTransformResult(
              await cfg.contextTransform(history),
            ).messages;
            messagesForCall = _stripOrphanedToolResults(messagesForCall);
            messagesForCall = _sanitizeHistory(messagesForCall);
            if (messagesForCall.length === 0) {
              messagesForCall = _recoverMinimalContext(history);
            }
            const _systemCount2 = messagesForCall.filter(m => m.role === 'system').length;
            if (messagesForCall.length === 0 || messagesForCall.length === _systemCount2) {
              events.emit({
                type: "error",
                message: "Conversation context was lost and could not be recovered. Use /resume <sessionId> or start a new turn.",
                reason: "context_unrecoverable",
                retryable: false,
              });
              stopReason = "error";
              events.emit({ type: "turn_end", turnId, stopReason });
              break;
            }
            // Compute post-compaction tokens to decide cooldown
            const newHistoryTokens = history.reduce((acc, m) => acc + estimateMessageTokens(m), 0);
            if (newHistoryTokens >= historyTokens) {
              // Tokens did not decrease — longer cooldown
              _lastCompactionTurnIndex = turnIndex + 7;
            } else {
              _lastCompactionTurnIndex = turnIndex;
            }
          }
        } catch {
          // Compaction failed — continue with original messages
        }
      }

      // ── Provider call + output-anomaly guard ─────────────────────────────
      // The guard may ask for a bounded guided/silent re-sample of the same
      // turn. Retries stay inside the turn: the discarded attempt never
      // reaches history, session or tool execution, and every decision is
      // emitted as an `output_anomaly` event plus an audit entry.
      let guardCorrection:
        | { badAssistant: Message; hint?: string; keepThinking?: boolean; thinkingOff?: boolean }
        | undefined;
      let guardAttempt = 0;
      const guardDiscarded: Message[] = [];
      let assembled!: ReturnType<typeof assembleTurn>;
      let acceptedMessage!: Message;

      for (;;) {
        // Guided retries append the discarded assistant attempt + the hint
        // locally for the next sample; history is never mutated.
        let attemptMessages = messagesForCall;
        if (guardCorrection) {
          attemptMessages = [...messagesForCall, guardCorrection.badAssistant];
          if (guardCorrection.hint) {
            attemptMessages.push({ role: "user", content: guardCorrection.hint });
          }
          if (guardCorrection.thinkingOff) {
            attemptMessages = attemptMessages.map((m) =>
              m.role === "assistant" ? stripThinkingForRequest(m) : m,
            );
          }
        }

        const streamEvents: AgentEvent[] = [];
        // Hard budget gate: never issue another provider request once a cap
        // is reached. Stop at the cap with a named reason, checkpoint, escalate.
        const preProviderViolation = budget?.checkProviderRequest() ?? null;
        if (preProviderViolation) {
          budgetViolation = preProviderViolation;
          events.emit({
            type: "error",
            message: preProviderViolation.message,
            reason: "budget",
            retryable: false,
          });
          await stopForViolation(preProviderViolation, turnId);
          await recordBudgetEscalation(cfg, preProviderViolation, history, budget, runId, {
            snapshot: false,
          });
          break turns;
        }
        const turnSpan: SpanHandle | undefined = tracer?.startSpan("dirgha.turn", {
          kind: "SPAN_KIND_INTERNAL",
          parent: runSpan,
          attributes: {
            "dirgha.turn.index": turnIndex,
            "dirgha.turn.id": turnId,
            "gen_ai.request.model": cfg.model,
          },
        });
        const providerSpan: SpanHandle | undefined = tracer?.startSpan(
          "dirgha.provider.request",
          {
            kind: "SPAN_KIND_CLIENT",
            parent: turnSpan ?? runSpan,
            attributes: {
              "gen_ai.operation.name": "chat",
              "gen_ai.system": cfg.provider.id,
              "gen_ai.request.model": cfg.model,
              "dirgha.turn.id": turnId,
              "dirgha.session.id": cfg.sessionId,
            },
          },
        );
        // Per-turn stream timeout: protects against provider hangs that
        // never send a terminal event. The loop signal (user Esc) still
        // takes precedence — a timeout fires only when the loop is not
        // already aborted. Uses the same raceSignals pattern as the tool
        // timeout for consistent cleanup.
        const streamTimeoutMs = cfg.streamTimeoutMs ?? 300_000;
        const ttfbTimeoutMs = cfg.streamTtfbTimeoutMs ?? 180_000;
        const streamCtrl = new AbortController();
        let firstStreamEvent = false;
        let streamTimeoutKind: "ttfb" | "total" | null = null;
        const streamTimer = streamTimeoutMs > 0
          ? setTimeout(() => {
              if (signal.aborted) return;
              streamTimeoutKind = "total";
              streamCtrl.abort();
            }, streamTimeoutMs)
          : null;
        const ttfbTimer = ttfbTimeoutMs > 0
          ? setTimeout(() => {
              if (signal.aborted || firstStreamEvent) return;
              streamTimeoutKind = "ttfb";
              streamCtrl.abort();
            }, ttfbTimeoutMs)
          : null;
        const { signal: streamSignal, cancel: cancelStreamRace } =
          streamTimeoutMs > 0 || ttfbTimeoutMs > 0
            ? raceSignals(signal, streamCtrl.signal)
            : { signal, cancel: () => {} };
        try {
          const dispatchModel = resolveModelForDispatch(activeModel);
          for await (const ev of activeProvider.stream({
            model: dispatchModel,
            messages: attemptMessages,
            tools: cfg.tools,
            signal: streamSignal,
            ...(cfg.thinking !== undefined ? { thinking: cfg.thinking } : {}),
          })) {
            firstStreamEvent = true;
            streamEvents.push(ev);
            events.emit(ev);
            if (signal.aborted) break;
          }
        } catch (rawErr) {
        const spanErrMsg =
          rawErr instanceof Error ? rawErr.message : String(rawErr);
        providerSpan?.setStatus("STATUS_CODE_ERROR", spanErrMsg);
        providerSpan?.end();
        turnSpan?.setStatus("STATUS_CODE_ERROR", spanErrMsg);
        turnSpan?.end();
        // Our own per-turn timeout is restructured as a plain "stream timed
        // out" error (never an AbortError) so the classifier maps it to the
        // retryable `timeout` reason instead of a user cancellation.
        const err =
          streamCtrl.signal.aborted && !signal.aborted
            ? new Error(
                streamTimeoutKind === "ttfb"
                  ? "stream TTFB timed out"
                  : "stream timed out",
              )
            : rawErr;
        // Only the caller's own signal is a clean cancellation. A provider
        // stream that stalls or times out must not be reported as `aborted`.
        const isAbort = signal.aborted;
        if (isAbort) {
          stopReason = "aborted";
          recordRequest(activeProvider.id, false, 0);
          events.emit({ type: "turn_end", turnId, stopReason });
          break turns;
        }
        const classified = cfg.errorClassifier?.classify(
          err,
          activeProvider.id,
          activeModel,
        );
        recordRequest(activeProvider.id, false, 0);
        if (classified?.reason === "rate_limit")
          recordRateLimit(activeProvider.id);
        // Suggest a known-good fallback model so the TUI can prompt the
        // user to switch instead of just dead-ending the turn. Only
        // fires for errors that look fixable by swapping models —
        // bad-id (400 "not a valid model"), deprecated, rate-limit,
        // or 5xx upstream failures.
        const errMsg = err instanceof Error ? err.message : String(err);
        recordHealthFailure(activeProvider.id, activeModel, errMsg);

        // ── Auto-compaction on context-length errors ──────────────────────
        // When the provider says the conversation exceeds the model's context
        // window, compact the history once and retry the same turn. Exactly
        // one retry: a second context-length 400 is surfaced as an honest
        // error instead of looping compact→retry forever.
        const contextLenRe =
          /context.?length|too long|maximum.*length|max.*tokens|token.?limit|context_length_exceeded|Message too long|string too long/i;
        if (contextLenRe.test(errMsg) && cfg.contextTransform && !_overflowRetried) {
          _overflowRetried = true;
          try {
            // force: the provider's 400 proves the token estimate was low,
            // so compact even if the threshold check says we are under it.
            const outcome = normaliseContextTransformResult(
              await cfg.contextTransform(history, { force: true }),
            );
            // Mutate history in-place — const prevents reassignment.
            if (outcome.compacted) {
              await adoptCompactedHistory(outcome.history);
            } else {
              replaceHistory(history, outcome.messages);
            }
            turnIndex--;
            continue turns;
          } catch {
            // Compaction itself failed — fall through to the error path.
          }
        }

        // ── Structural 400 recovery — progressive history repair ─────────────
        // When a provider rejects our message sequence (bad tool ordering,
        // orphaned results, consecutive same-role, etc.) retrying with the
        // same broken history will fail identically. Instead, escalate through
        // three repair levels so the session never dies from a bad history.
        const is400Structural =
          /\b400\b|bad.?request|invalid.*message|tool.*role|messages.*tool|tool_result.*tool_use|empty.?input/i.test(
            errMsg,
          ) &&
          !/context.?length|too long|max.*tokens|context_length_exceeded/i.test(
            errMsg,
          );
        if (is400Structural && _historyRepairLevel < 4) {
          // Helper: after any repair, ensure history is never empty.
          // An empty messages array will fail with a different error; keep at
          // minimum the system messages, or the last user message as a fallback.
          const ensureNonEmpty = (msgs: Message[]): Message[] => {
            if (msgs.length > 0) return msgs;
            return _recoverMinimalContext(history);
          };
          if (_historyRepairLevel === 0) {
            _historyRepairLevel = 1;
            const repaired = ensureNonEmpty(_sanitizeHistory(history));
            history.length = 0;
            history.push(...repaired);
          } else if (_historyRepairLevel === 1) {
            // Level 2: targeted orphan cleanup — strip tool_result messages
            // that have no matching tool_use above them. This is the most
            // common cause of structural 400s after compaction and is free
            // (no LLM call, no I/O).
            _historyRepairLevel = 2;
            const deorphaned = ensureNonEmpty(
              _stripOrphanedToolResults(_sanitizeHistory(history)),
            );
            history.length = 0;
            history.push(...deorphaned);
          } else if (_historyRepairLevel === 2) {
            _historyRepairLevel = 3;
            const stripped = ensureNonEmpty(_stripAllToolTurns(history));
            history.length = 0;
            history.push(...stripped);
            events.emit({
              type: "error",
              message:
                "Tool history stripped due to repeated API errors — continuing with text context only.",
              retryable: true,
            });
          } else if (_historyRepairLevel === 3) {
            _historyRepairLevel = 4;
            const system = history.filter((m) => m.role === "system");
            const recent = history.filter((m) => m.role !== "system").slice(-6);
            const truncated = ensureNonEmpty([...system, ...recent]);
            history.length = 0;
            history.push(...truncated);
            events.emit({
              type: "error",
              message:
                "Context reset due to persistent API errors — conversation restarted from recent history.",
              retryable: true,
            });
          }
          turnIndex--;
          continue turns;
        }

        // ── Classify the error ───────────────────────────────────────────────
        // Use the injected classifier if available; otherwise fall back to
        // a simple heuristic. The classifier returns structured hints about
        // retryability and whether a model-fallback is appropriate.
        const isModelNotFound =
          /not a valid model id|deprecated|model_not_found/i.test(errMsg);
        if (isModelNotFound) {
          recordFailover(activeModel);
        }
        events.emit({
          type: "error",
          message: errMsg,
          ...(err instanceof ProviderError && err.code !== undefined
            ? { code: err.code }
            : {}),
          reason: classified?.reason ?? (isModelNotFound ? "model_not_found" : undefined),
          retryable: classified?.retryable ?? (isModelNotFound ? false : false),
          ...(classified?.userMessage !== undefined
            ? { userMessage: classified.userMessage }
            : {}),
        });

        const reasonMaxRetries =
          PER_REASON_MAX_RETRIES[classified?.reason ?? ""] ??
          DEFAULT_MAX_RETRIES;

        // ── Fallback chain advancement ──────────────────────────────────────
        // When the model is gone (model_not_found / deprecated) OR retries
        // are exhausted with shouldFallback=true, advance through the user's
        // declared fallbackModels list. Each entry builds a fresh provider
        // via cfg.providerFactory so the new model's auth, endpoint, and
        // client are correctly constructed.
        const shouldFallback =
          isModelNotFound ||
          (classified?.shouldFallback && retriesForTurn >= reasonMaxRetries);

        if (shouldFallback && cfg.fallbackModels && cfg.providerFactory) {
          if (_fallbackIndex < cfg.fallbackModels.length) {
            const fbEntry = cfg.fallbackModels[_fallbackIndex];
            _fallbackIndex++;
            // Skip if it's the same model we're already on (would loop the same error)
            if (fbEntry.model !== activeModel) {
              try {
                const fbProvider = cfg.providerFactory(fbEntry.model);
                // Swap the provider and model in-place so subsequent turns
                // use the new backend.
                activeProvider = fbProvider;
                activeModel = fbEntry.model;
                // Reset per-turn retry state for the new provider
                retriesForTurn = 0;
                _historyRepairLevel = 0;
                events.emit({
                  type: "error",
                  message: `Fallback to ${fbEntry.model}`,
                  reason: "failover",
                  failoverModel: fbEntry.model,
                  retryable: true,
                });
                turnIndex--;
                continue turns;
              } catch (fbErr) {
                events.emit({
                  type: "error",
                  message: `Fallback to ${fbEntry.model} failed: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`,
                  reason: "failover",
                  retryable: false,
                });
                // Try the next fallback entry on the next error
                turnIndex--;
                continue turns;
              }
            }
          }
        }

        if (
          classified?.retryable &&
          retriesForTurn < reasonMaxRetries
        ) {
          retriesForTurn++;
          const backoff = classified.backoffMs ?? 1000;
          await new Promise((r) => setTimeout(r, backoff));
          // Bug 5 fix: decrement turnIndex before continue so the for-loop's
          // post-increment restores it to the same value. Without this, every
          // retry consumed a turn budget slot — with maxTurns=3 and 3 retries
          // on turn 0, the loop exited before any real agent work happened.
          turnIndex--;
          continue turns;
        }

        stopReason = "error";
        events.emit({ type: "turn_end", turnId, stopReason });
        break turns;
      } finally {
        // Clean up per-turn stream timeout resources. The timer and race
        // signal must be disposed every turn regardless of success/failure
        // to prevent timer leaks across long autonomous sprints. The catch
        // path owns thrown-abort turn completion; normal provider completion
        // is checked below so each turn emits exactly one terminal event.
        if (streamTimer) clearTimeout(streamTimer);
        if (ttfbTimer) clearTimeout(ttfbTimer);
        cancelStreamRace();
      }

        // Abort via signal.aborted break (not thrown AbortError): treat identically.
        if (signal.aborted) {
          providerSpan?.end();
          turnSpan?.end();
          stopReason = "aborted";
          events.emit({ type: "turn_end", turnId, stopReason });
          break turns;
        }

        assembled = assembleTurn(streamEvents);
      totals.inputTokens += assembled.inputTokens;
      totals.outputTokens += assembled.outputTokens;
      totals.cachedTokens += assembled.cachedTokens;
      recordRequest(activeProvider.id, true, 0);
      recordHealthSuccess(activeProvider.id, activeModel, 0);
      retriesForTurn = 0;
      _historyRepairLevel = 0; // reset repair level after a clean successful turn
      _overflowRetried = false; // a later provider request gets its own one-shot recovery
      const priced = estimateStepCost(activeProvider.id, activeModel, {
        inputTokens: assembled.inputTokens,
        outputTokens: assembled.outputTokens,
        cachedTokens: assembled.cachedTokens,
      });
      let stepCostUsd: number | null = priced.costUsd;
      if (cfg.costCalculator) {
        const customCost = cfg.costCalculator(
          assembled.inputTokens,
          assembled.outputTokens,
          assembled.cachedTokens,
        );
        stepCostUsd = Number.isFinite(customCost) && customCost >= 0 ? customCost : null;
      }
      totals.costUsd += stepCostUsd ?? 0;
      events.emit({
        type: "step_cost",
        sessionId: cfg.sessionId,
        turnIndex,
        role: loopRole,
        model: activeModel,
        provider: activeProvider.id,
        inputTokens: assembled.inputTokens,
        outputTokens: assembled.outputTokens,
        cachedTokens: assembled.cachedTokens,
        costUsd: stepCostUsd,
        pricing: priced.pricing,
      });
      budget?.recordUsage({
        inputTokens: assembled.inputTokens,
        outputTokens: assembled.outputTokens,
        cachedTokens: assembled.cachedTokens,
        costUsd: stepCostUsd ?? 0,
      });
      cfg.ledger?.record({
        runId,
        sessionId: cfg.sessionId,
        provider: activeProvider.id,
        model: activeModel,
        inputTokens: assembled.inputTokens,
        outputTokens: assembled.outputTokens,
        cachedTokens: assembled.cachedTokens,
      });
      providerSpan?.setAttributes({
        "gen_ai.usage.input_tokens": assembled.inputTokens,
        "gen_ai.usage.output_tokens": assembled.outputTokens,
        "gen_ai.usage.cached_tokens": assembled.cachedTokens,
      });
      providerSpan?.end();
      turnSpan?.setAttributes({
        "dirgha.turn.stop_reason": "completed",
        "gen_ai.usage.input_tokens": assembled.inputTokens,
        "gen_ai.usage.output_tokens": assembled.outputTokens,
      });
      turnSpan?.end();

        // ── Output-anomaly guard ───────────────────────────────────────────
        const attemptToolUses = extractToolUses(assembled.message);
        const attemptStopReason: StopReason =
          assembled.stopReason ?? (attemptToolUses.length > 0 ? "tool_use" : "end_turn");
        let guardDecision: OutputGuardDecision | undefined;
        if (outputGuard) {
          guardDecision = outputGuard(assembled.message, {
            stopReason: attemptStopReason,
            messageLength: history.length,
            turnIndex,
          });
        }
        if (guardDecision && (guardDecision.tag !== "accept" || guardDecision.sanitized)) {
          const action: OutputAnomalyRecord["action"] = guardDecision.retry
            ? "retry"
            : guardDecision.tag === "toollike-rebuild"
              ? "rebuild"
              : guardDecision.tag.includes("placeholder")
                ? "placeholder"
                : guardDecision.tag.includes("stripped")
                  ? "strip"
                  : "accept";
          const record: OutputAnomalyRecord = {
            turnIndex,
            attempt: guardAttempt,
            tag: guardDecision.tag,
            action,
            retry: guardDecision.retry,
            sanitized: guardDecision.sanitized,
            stopReason: attemptStopReason,
            ...(guardDecision.fingerprint ? { fingerprint: guardDecision.fingerprint } : {}),
          };
          outputAnomalies.push(record);
          events.emit({
            type: "output_anomaly",
            sessionId: cfg.sessionId,
            ...record,
          });
          if (cfg.session) {
            void cfg.session.append({
              type: "system",
              ts: runtime.iso(),
              event: "output_anomaly",
              data: { ...record },
            });
          }
          const auditEntry = {
            ts: runtime.iso(),
            kind: "output_anomaly",
            actor: cfg.sessionId,
            summary: `output anomaly ${guardDecision.tag} (${action}) at turn ${turnIndex} attempt ${guardAttempt}`,
            ...record,
          };
          try {
            if (cfg.auditSink) await cfg.auditSink(auditEntry);
            else await appendAudit(auditEntry);
          } catch {
            /* audit emission must never break the run */
          }
        }
        if (guardDecision?.retry && !signal.aborted) {
          const discarded = guardDecision.message ?? assembled.message;
          if (guardDecision.retryHint) {
            const keepThinking = guardDecision.keepThinking === true;
            if (
              keepThinking &&
              !hasResumeHeadroom(
                cfg.contextLimit ?? 128_000,
                messagesForCall,
                discarded,
                guardDecision.retryHint,
              )
            ) {
              // Not enough room to replay the truncated assistant: accept it
              // and let compaction take over instead of overflowing.
              guardCorrection = undefined;
            } else {
              if (keepThinking) guardDiscarded.push(discarded);
              else guardDiscarded.length = 0;
              guardCorrection = {
                badAssistant: keepThinking
                  ? keepThinkingAssistant(discarded)
                  : stripThinkingForRequest(discarded),
                hint: guardDecision.retryHint,
                thinkingOff: guardDecision.thinkingOff === true,
              };
              guardAttempt++;
              stepCount += 1;
              continue;
            }
          } else {
            guardCorrection = undefined;
            guardDiscarded.length = 0;
            guardAttempt++;
            stepCount += 1;
            continue;
          }
        }
        acceptedMessage = guardDecision?.message ?? assembled.message;
        if (guardDiscarded.length > 0) {
          acceptedMessage = mergeResumedAssistant(guardDiscarded, acceptedMessage);
        }
        break;
      }

      const toolUses = extractToolUses(acceptedMessage);
      // Always push the assistant message when there are tool calls — the
      // provider requires tool results to follow an assistant message with
      // tool_calls. For pure-text turns with no content, skip to avoid
      // sending content:[] which some providers also reject.
      const parts = Array.isArray(acceptedMessage.content)
        ? acceptedMessage.content
        : [];
      if (parts.length > 0 || toolUses.length > 0) {
        history.push(acceptedMessage);
        _localLoopGuard.observeMessage(acceptedMessage);
        persistMessage({ type: "message", ts: runtime.iso(), message: acceptedMessage });
      }
      // Hard cap check right after usage is recorded: crossing a token/cost
      // cap kills the run before any tool call or follow-up provider request.
      const postProviderViolation = budget?.check("post_provider") ?? null;
      if (postProviderViolation) {
        budgetViolation = postProviderViolation;
        events.emit({
          type: "error",
          message: postProviderViolation.message,
          reason: "budget",
          retryable: false,
        });
        // The cap landed with tool calls still pending: record synthetic budget
        // results so the transcript keeps a valid tool_use/tool_result pairing
        // and stays resumable.
        if (toolUses.length > 0) {
          const historyLenBeforeBudget = history.length;
          const appended = appendToolResults(
            history,
            toolUses.map((call) => ({
              toolUseId: call.id,
              content: `[BUDGET] ${postProviderViolation.cap} cap reached before tool execution`,
              isError: true,
            })),
          );
          history.length = 0;
          history.push(...appended);
          if (cfg.session) {
            for (const toolResultMsg of appended.slice(historyLenBeforeBudget)) {
              try {
                await cfg.session.append({
                  type: "message",
                  ts: new Date(clock()).toISOString(),
                  message: toolResultMsg,
                });
              } catch {
                /* session append is best-effort */
              }
            }
          }
        }
        await stopForViolation(postProviderViolation, turnId);
        await recordBudgetEscalation(cfg, postProviderViolation, history, budget, runId, {
          snapshot: false,
        });
        break;
      }
      try {
        cfg.loopDetector?.track({
          toolCalls: toolUses.map((t) => ({ name: t.name, args: t.input })),
          message: acceptedMessage,
        });
      } catch {
        // loopDetector.track may throw with malformed tool inputs;
        // don't let it poison history — treat as no tools and exit.
        console.error(
          `[agent-loop] loopDetector.track failed for session ${cfg.sessionId}`,
        );
        events.emit({ type: "turn_end", turnId, stopReason: "end_turn" });
        break;
      }

      // Budget check after the model turn (tokens/cost/time/steps). If a cap
      // is hit with pending tool calls, record synthetic budget tool results
      // so the transcript remains structurally valid and resumable.
      const modelBudgetHit = checkBudget();
      if (modelBudgetHit) {
        if (toolUses.length > 0) {
          const historyLenBeforeBudget = history.length;
          const appended = appendToolResults(
            history,
            toolUses.map((call) => ({
              toolUseId: call.id,
              content: `[BUDGET] ${modelBudgetHit.cap} cap reached before tool execution`,
              isError: true,
            })),
          );
          history.length = 0;
          history.push(...appended);
          if (cfg.session) {
            for (const toolResultMsg of appended.slice(historyLenBeforeBudget)) {
              try {
                await cfg.session.append({
                  type: "message",
                  ts: new Date(clock()).toISOString(),
                  message: toolResultMsg,
                });
              } catch {
                /* session append is best-effort */
              }
            }
          }
        }
        await stopForBudget(modelBudgetHit, turnId);
        break;
      }

      if (toolUses.length === 0) {
        await observeProgress(cfg, {
          turn: turnIndex,
          assistantText: messageText(acceptedMessage),
          toolCalls: [],
        });
        // A final answer on the last allowed turn is a completed run, not a
        // max-turns stop: the model stopped on its own.
        events.emit({ type: "turn_end", turnId, stopReason: "end_turn" });
        try {
          await cfg.hooks?.afterTurn?.(turnIndex, totals);
        } catch {}
        void flushAuditEntries(cfg.sessionId);
        break;
      }

      const remainingToolBudget =
        caps.maxToolCalls === undefined
          ? toolUses.length
          : Math.max(0, caps.maxToolCalls - toolCallCount);
      const allowedToolUses = toolUses.slice(0, remainingToolBudget);
      const cappedToolUses = toolUses.slice(remainingToolBudget);
      const toolOutcome = await executeToolCalls(
        allowedToolUses,
        cfg,
        events,
        budget,
        tracer,
        runSpan,
        repeatGuard,
      );
      const toolResults = toolOutcome.results;
      toolCallCount += toolResults.length;
      for (const call of cappedToolUses) {
        toolResults.push({
          call,
          result: {
            content: `[BUDGET] tool-call cap reached (${caps.maxToolCalls})`,
            isError: true,
          },
        });
      }
      if (toolOutcome.budgetViolation) {
        budgetViolation = toolOutcome.budgetViolation;
        // Persist the tool results we do have (including the synthetic
        // blocked result) so the checkpoint keeps a valid tool_use/tool_result
        // pairing for resume.
        const historyLenBeforeBudget = history.length;
        const appendedBudget = appendToolResults(
          history,
          toolResults.map((r) => ({
            toolUseId: r.call.id,
            content: r.result.content,
            isError: r.result.isError,
          })),
        );
        history.length = 0;
        history.push(...appendedBudget);
        for (const toolResultMsg of appendedBudget.slice(historyLenBeforeBudget)) {
          persistMessage({ type: "message", ts: runtime.iso(), message: toolResultMsg });
        }
        events.emit({
          type: "error",
          message: toolOutcome.budgetViolation.message,
          reason: "budget",
          retryable: false,
        });
        await stopForViolation(toolOutcome.budgetViolation, turnId);
        await recordBudgetEscalation(cfg, toolOutcome.budgetViolation, history, budget, runId, {
          snapshot: false,
        });
        break;
      }
      let doomLoop: { reason: string } | undefined;
      let unansweredQuestion: string | undefined;
      for (const tr of toolResults) {
        const control = toolControlSignal(tr.result);
        if (control?.signal !== "doom_loop") continue;
        const reason = control.reason ?? (tr.result.content || `Tool "${tr.call.name}" requested doom_loop`);
        tr.result = {
          content: tr.result.content || reason,
          isError: true,
          ...(tr.result.durationMs !== undefined ? { durationMs: tr.result.durationMs } : {}),
          metadata: { ...tr.result.metadata, signal: "doom_loop" },
        };
        doomLoop = { reason };
        break;
      }
      if (!doomLoop) {
        for (const tr of toolResults) {
          const control = toolControlSignal(tr.result);
          if (control?.signal !== "question") continue;
          if (!cfg.askQuestion) {
            unansweredQuestion = `Tool "${tr.call.name}" asked a question but no interactive answer handler is available. Resume in an interactive session to answer it.`;
            tr.result = {
              content: `[QUESTION] ${unansweredQuestion}`,
              isError: true,
              ...(tr.result.durationMs !== undefined ? { durationMs: tr.result.durationMs } : {}),
              metadata: { ...tr.result.metadata, signal: "question_unanswered" },
            };
            break;
          }
          let answer: string | null = null;
          const removeAbort: { fn?: () => void } = {};
          try {
            answer = await Promise.race([
              cfg.askQuestion(control.question, control.options ?? [], signal),
              new Promise<null>((resolve) => {
                if (signal.aborted) {
                  resolve(null);
                  return;
                }
                const onAbort = (): void => resolve(null);
                signal.addEventListener("abort", onAbort, { once: true });
                removeAbort.fn = () => signal.removeEventListener("abort", onAbort);
              }),
            ]);
          } catch (error) {
            unansweredQuestion = `Question handler failed for tool "${tr.call.name}": ${error instanceof Error ? error.message : String(error)}. Resume in an interactive session to answer it.`;
          } finally {
            removeAbort.fn?.();
          }
          if (unansweredQuestion) {
            tr.result = {
              content: `[QUESTION] ${unansweredQuestion}`,
              isError: true,
              ...(tr.result.durationMs !== undefined ? { durationMs: tr.result.durationMs } : {}),
              metadata: { ...tr.result.metadata, signal: "question_unanswered" },
            };
            break;
          }
          if (answer === null) {
            unansweredQuestion = signal.aborted
              ? `Question from tool "${tr.call.name}" was cancelled before it was answered.`
              : `Question from tool "${tr.call.name}" was not answered. Resume in an interactive session to answer it.`;
            tr.result = {
              content: `[QUESTION] ${unansweredQuestion}`,
              isError: true,
              ...(tr.result.durationMs !== undefined ? { durationMs: tr.result.durationMs } : {}),
              metadata: { ...tr.result.metadata, signal: "question_unanswered" },
            };
            break;
          }
          tr.result = {
            content: `The user answered: ${answer}`,
            isError: false,
            ...(tr.result.durationMs !== undefined ? { durationMs: tr.result.durationMs } : {}),
            metadata: { ...tr.result.metadata, signal: "answered", answer },
          };
        }
      }
      await observeProgress(cfg, {
        turn: turnIndex,
        assistantText: messageText(acceptedMessage),
        toolCalls: toolResults.map((tr) => ({
          name: tr.call.name,
          input: tr.call.input,
          isError: tr.result.isError,
          content: tr.result.content,
        })),
      });
      const isBudgetSynthetic = (r: { result: ToolResult }): boolean =>
        r.result.isError === true &&
        r.result.content.startsWith("[BUDGET]");
      const isRepeatGuardBlock = (r: { result: ToolResult }): boolean =>
        r.result.isError === true &&
        r.result.content.startsWith("[repeat-guard]");
      for (const tr of toolResults) {
        if (!isBudgetSynthetic(tr) && !isRepeatGuardBlock(tr)) {
          _localLoopGuard.observe(tr.call, tr.result);
        }
      }
      // A turn whose calls were all blocked by the repeat guard is owned by
      // that guard (it fuses at its own threshold); do not double-count it as
      // a no-progress turn for the local loop guard.
      const onlyRepeatGuardBlocks =
        toolResults.length > 0 && toolResults.every((tr) => isRepeatGuardBlock(tr));
      _localLoopGuard.observeTurnProgress(
        onlyRepeatGuardBlocks ||
          toolResults.some(
            (tr) => tr.result.isError !== true && !isBudgetSynthetic(tr),
          ),
      );
      if (_localLoopGuard.isLoopDetected()) {
        const reason = _localLoopGuard.reason() ?? 'loop detected';
        events.emit({
          type: 'error',
          message: `[loop] ${reason} — aborting session to prevent infinite loop`,
          reason: 'loop',
          retryable: false,
        });
      }
      const historyLenBeforeResults = history.length;
      const appended = appendToolResults(
        history,
        toolResults.map((r) => ({
          toolUseId: r.call.id,
          content: r.result.content,
          isError: r.result.isError,
        })),
      );
      history.length = 0;
      history.push(...appended);
      for (const toolResultMsg of appended.slice(historyLenBeforeResults)) {
        persistMessage({ type: "message", ts: runtime.iso(), message: toolResultMsg });
      }

      // Defensive: ensure history ends with a valid sequence for the next
      // turn. If tool results were appended without a preceding assistant
      // message carrying tool_calls (e.g. due to a provider or compaction
      // anomaly), the next API call would get orphaned role:"tool" /
      // role:"user" tool_result messages and trigger HTTP 400.
      // Strip any dangling tool-result messages that lack a prior assistant
      // message with tool_use parts.
      while (history.length > 0) {
        const last = history[history.length - 1];
        const hasToolResults =
          Array.isArray(last.content) &&
          last.content.some((p) => p.type === "tool_result");
        if (!hasToolResults) break;
        // Check if the message before this one is an assistant with tool_use
        if (history.length >= 2) {
          const prev = history[history.length - 2];
          if (
            prev.role === "assistant" &&
            Array.isArray(prev.content) &&
            prev.content.some((p) => p.type === "tool_use")
          ) {
            break; // valid sequence
          }
        }
        // Dangling tool result — remove it to avoid HTTP 400
        history.pop();
      }

      if (doomLoop) {
        await stopForLoop("doom_loop", doomLoop.reason, turnId, turnIndex);
        break;
      }
      if (unansweredQuestion) {
        if (signal.aborted) {
          stopReason = "aborted";
          events.emit({ type: "turn_end", turnId, stopReason });
          break;
        }
        await stopForLoop("question_unanswered", unansweredQuestion, turnId, turnIndex);
        break;
      }
      if (toolOutcome.repeatFuse) {
        await stopForLoop("repeated_tool_call", toolOutcome.repeatFuse, turnId, turnIndex);
        break;
      }
      const repeatNudges = repeatGuard.drainNudges();
      if (repeatNudges.length > 0) {
        const nudgeMessage: Message = {
          role: "user",
          content: repeatNudges.join("\n\n"),
        };
        history.push(nudgeMessage);
        persistMessage({
          type: "message",
          ts: runtime.iso(),
          message: nudgeMessage,
        });
      }

      const postToolBudgetHit = checkBudget();
      if (postToolBudgetHit) {
        await stopForBudget(postToolBudgetHit, turnId);
        break;
      }
      if (_localLoopGuard.isLoopDetected()) {
        const pattern = _localLoopGuard.pattern() ?? "repeated_tool_call";
        const reason = _localLoopGuard.reason() ?? "loop detected";
        await stopForLoop(pattern, reason, turnId, turnIndex);
        break;
      }

      const aborted = cfg.signal?.aborted === true || toolResults.some((r) =>
        r.result.isError === true &&
        (r.result.metadata?.fatal_to_loop === true || r.result.error?.fatal_to_loop === true));
      if (aborted) {
        stopReason = "aborted";
        events.emit({ type: "turn_end", turnId, stopReason });
        try {
          await cfg.hooks?.afterTurn?.(turnIndex, totals);
        } catch {}
        void flushAuditEntries(cfg.sessionId);
        break;
      }

      events.emit({ type: "turn_end", turnId, stopReason: "tool_use" });
      // The model still wants tools but there is no turn budget left: the
      // run was cut off, so report it as a max-turns stop rather than ok.
      if (turnIndex >= maxTurns - 1) stopReason = "max_turns";
      try {
        await cfg.hooks?.afterTurn?.(turnIndex, totals);
      } catch {}
      void flushAuditEntries(cfg.sessionId);
    }
  } finally {
    loopController.abort();
    runSpan?.setAttributes({
      "dirgha.stop_reason": stopReason,
      "gen_ai.usage.input_tokens": totals.inputTokens,
      "gen_ai.usage.output_tokens": totals.outputTokens,
      "gen_ai.usage.cached_tokens": totals.cachedTokens,
      "dirgha.usage.cost_usd": totals.costUsd,
      ...(budgetViolation
        ? {
            "dirgha.budget.cap": budgetViolation.cap,
            "dirgha.budget.used": budgetViolation.used,
            "dirgha.budget.limit": budgetViolation.limit,
          }
        : {}),
    });
    // Read the stop reason as a plain string: cap stops are recorded by the
    // stop helpers above, which flow analysis cannot see through, so the
    // narrowed union would otherwise reject the "budget" comparison.
    const finalStopReason: string = stopReason;
    runSpan?.setStatus(
      finalStopReason === "error" || finalStopReason === "budget"
        ? "STATUS_CODE_ERROR"
        : "STATUS_CODE_OK",
      finalStopReason === "budget" && budgetViolation
        ? budgetViolation.message
        : undefined,
    );
    runSpan?.end();
    events.emit({
      type: "agent_end",
      sessionId: cfg.sessionId,
      stopReason,
      usage: totals,
    });
  }

  await flushSessionWrites();

  return {
    messages: history,
    usage: totals,
    stopReason,
    turnCount,
    sessionId: cfg.sessionId,
    stepCount,
    toolCallCount,
    ...(finalCheckpoint ? { checkpoint: finalCheckpoint } : {}),
    ...(finalEscalation ? { escalation: finalEscalation } : {}),
    ...(stopDetail ? { stopDetail } : {}),
    ...(budgetViolation ? { budgetExceeded: budgetViolation } : {}),
    ...(outputAnomalies.length > 0 ? { outputAnomalies } : {}),
  };
}

async function observeProgress(
  cfg: AgentLoopConfig,
  obs: TurnObservation,
): Promise<void> {
  if (!cfg.progressLedger) return;
  try {
    await cfg.progressLedger.observeTurn(obs);
  } catch {
    /* progress ledger persistence must not crash the agent loop */
  }
}

async function executeToolCalls(
  toolUses: ToolCall[],
  cfg: AgentLoopConfig,
  events: EventStream,
  budget: RunBudget | null = null,
  tracer?: Tracer,
  parentSpan?: SpanHandle,
  repeatGuard?: RepeatGuard,
): Promise<{
  results: Array<{ call: ToolCall; result: ToolResult }>;
  budgetViolation?: BudgetViolation;
  repeatFuse?: string;
}> {
  const runtime = cfg.runtime ?? createSystemRuntime();
  let violation: BudgetViolation | null = null;
  let repeatFuse: string | undefined;

  const blockedResult = (
    call: ToolCall,
    input: unknown,
    reason: BudgetViolation,
  ): { call: ToolCall; result: ToolResult } => {
    const result: ToolResult = {
      content: `[BUDGET] ${reason.message}`,
      isError: true,
    };
    events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input });
    events.emit({
      type: "tool_exec_end",
      id: call.id,
      output: result.content,
      isError: true,
      durationMs: 0,
    });
    return { call: { ...call, input }, result };
  };

  const blockedApprovalResult = (
    call: ToolCall,
    input: unknown,
    content: string,
  ): { call: ToolCall; result: ToolResult } => {
    const result: ToolResult = { content, isError: true };
    events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input });
    events.emit({
      type: "tool_exec_end",
      id: call.id,
      output: result.content,
      isError: true,
      durationMs: 0,
    });
    return { call: { ...call, input }, result };
  };

  const run = async (
    call: ToolCall,
  ): Promise<{ call: ToolCall; result: ToolResult }> => {
    let input = call.input;
    const sandboxCall = isSandboxTool(call.name, cfg.sandboxToolNames);
    // Hard budget gate before the tool call (hooks, approvals, executor).
    const preViolation = budget?.checkToolCall(sandboxCall) ?? null;
    if (preViolation) {
      violation = violation ?? preViolation;
      return blockedResult(call, input, preViolation);
    }
    if (isJsonParseFailure(input)) {
      const truncated = input.raw.length > 400 ? input.raw.slice(0, 400) + "…" : input.raw;
      const result: ToolResult = {
        content: `Your tool call had invalid JSON arguments and was rejected. Original raw input (truncated): ${truncated}. Please re-emit the call with valid JSON.`,
        isError: true,
      };
      events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input: call.input });
      events.emit({ type: "tool_exec_end", id: call.id, output: result.content, isError: true, durationMs: 0 });
      return { call, result };
    }
    if (repeatGuard) {
      const repeatDecision = repeatGuard.checkCall(call);
      if (repeatDecision.action === "block") {
        const result: ToolResult = {
          content: repeatDecision.reason ?? "[repeat-guard] Blocked repeated call",
          isError: true,
        };
        events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input: call.input });
        events.emit({
          type: "tool_exec_end",
          id: call.id,
          output: result.content,
          isError: true,
          durationMs: 0,
        });
        if (repeatDecision.fuse) {
          repeatFuse = `repeat guard fuse: ${call.name} repeated after repeated identical output`;
        }
        return { call, result };
      }
    }
    if (cfg.hooks?.beforeToolCall) {
      try {
        const decision = await cfg.hooks.beforeToolCall(call);
        if (decision?.block) {
          const blockReason =
            decision.reason ??
            `Tool '${call.name}' is not allowed in current mode.`;
          const result: ToolResult = {
            content: `[MODE BLOCK] ${blockReason}`,
            isError: true,
          };
          // Emit start so the projection has an item to transition to
          // "blocked" state. Without this, tool_exec_end maps over nothing.
          events.emit({
            type: "tool_exec_start",
            id: call.id,
            name: call.name,
            input: call.input,
          });
          events.emit({
            type: "tool_exec_end",
            id: call.id,
            output: result.content,
            isError: true,
            durationMs: 0,
          });
          return { call, result };
        }
        if (
          decision &&
          !decision.block &&
          decision.replaceInput !== undefined
        ) {
          input = decision.replaceInput;
        }
      } catch (hookErr) {
        const result: ToolResult = {
          content: `Hook error: ${hookErr instanceof Error ? hookErr.message : String(hookErr)}`,
          isError: true,
        };
        events.emit({
          type: "tool_exec_start",
          id: call.id,
          name: call.name,
          input: call.input,
        });
        events.emit({
          type: "tool_exec_end",
          id: call.id,
          output: result.content,
          isError: true,
          durationMs: 0,
        });
        return { call, result };
      }
    }
    const effectiveCall = { ...call, input };
    let permissionDecision: ToolPermissionDecision | undefined;
    try {
      permissionDecision = cfg.toolExecutor.checkPermission?.(effectiveCall);
    } catch (error) {
      const result: ToolResult = {
        content: `[MODE BLOCK] Permission evaluation failed closed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
      events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input });
      events.emit({ type: "tool_exec_end", id: call.id, output: result.content, isError: true, durationMs: 0 });
      return { call, result };
    }

    let approvalRequired = permissionDecision?.allowed !== false && permissionDecision?.requiresApproval === true;
    try {
      approvalRequired ||= cfg.approvalBus?.requiresApproval(call.name, input) === true;
    } catch (error) {
      const result: ToolResult = {
        content: `[MODE BLOCK] Approval policy failed closed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
      events.emit({ type: "tool_exec_start", id: call.id, name: call.name, input });
      events.emit({ type: "tool_exec_end", id: call.id, output: result.content, isError: true, durationMs: 0 });
      return { call, result };
    }

    let permissionApproved = cfg.autoApprove === true;
    if (approvalRequired && !permissionApproved) {
      const promptAvailable =
        cfg.approvalBus !== undefined &&
        (cfg.approvalBus.canPrompt?.() ?? true);
      if (!promptAvailable) {
        return blockedApprovalResult(
          call,
          input,
          approvalBlockMessage(
            call.name,
            permissionDecision?.reason,
            false,
          ),
        );
      }
      const removeApprovalAbort: { fn: (() => void) | null } = { fn: null };
      let decision: ApprovalDecision = "deny";
      if (cfg.approvalBus) {
        try {
          decision = cfg.signal
            ? await Promise.race([
                cfg.approvalBus.request({
                  id: call.id,
                  tool: call.name,
                  summary: `${call.name}: ${truncateForSummary(input)}`,
                  input,
                  signal: cfg.signal,
                }),
                new Promise<"deny">((res) => {
                  if (cfg.signal!.aborted) {
                    res("deny");
                    return;
                  }
                  const handler = (): void => res("deny");
                  cfg.signal!.addEventListener("abort", handler, { once: true });
                  removeApprovalAbort.fn = () => {
                    cfg.signal!.removeEventListener("abort", handler);
                  };
                }),
              ])
            : await cfg.approvalBus.request({
                id: call.id,
                tool: call.name,
                summary: `${call.name}: ${truncateForSummary(input)}`,
                input,
              });
        } catch {
          decision = "deny";
        }
      }
      removeApprovalAbort.fn?.();
      if (!isApprovalGrant(decision)) {
        return blockedApprovalResult(
          call,
          input,
          approvalBlockMessage(
            call.name,
            permissionDecision?.reason,
            true,
          ),
        );
      }
      permissionApproved = true;
    }

    // Re-check right before execution so concurrent/approval-delayed calls
    // cannot slip past a cap reached while they were waiting.
    const execViolation = budget?.checkToolCall(sandboxCall) ?? null;
    if (execViolation) {
      violation = violation ?? execViolation;
      return blockedResult(call, input, execViolation);
    }
    budget?.recordToolCall({ sandbox: sandboxCall });

    events.emit({
      type: "tool_exec_start",
      id: call.id,
      name: call.name,
      input,
    });

    const toolSpan: SpanHandle | undefined = tracer?.startSpan("dirgha.tool", {
      kind: "SPAN_KIND_INTERNAL",
      parent: parentSpan,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": call.name,
        "dirgha.tool.call_id": call.id,
        "dirgha.session.id": cfg.sessionId,
        "dirgha.tool.sandbox": sandboxCall,
      },
    });

    const baseToolTimeoutMs = cfg.toolTimeoutMs ?? 600_000;
    const requestedTimeoutMs =
      input && typeof input === "object" && typeof (input as { timeoutMs?: unknown }).timeoutMs === "number"
        ? (input as { timeoutMs: number }).timeoutMs
        : undefined;
    const toolTimeoutMs =
      requestedTimeoutMs !== undefined &&
      Number.isFinite(requestedTimeoutMs) &&
      requestedTimeoutMs > 0
        ? Math.max(baseToolTimeoutMs, requestedTimeoutMs + 10_000)
        : baseToolTimeoutMs;
    const toolTimeoutLabel = `${Math.round(toolTimeoutMs / 1000)}s`;
    const toolTimeoutCtrl = new AbortController();
    const toolTimer = setTimeout(() => toolTimeoutCtrl.abort(), toolTimeoutMs);
    const { signal: toolSignal, cancel: cancelToolRace } = raceSignals(
      cfg.signal!,
      toolTimeoutCtrl.signal,
    );

    const started = runtime.now();
    let result: ToolResult;
    let toolTimedOut = false;
    try {
      result = await cfg.toolExecutor.execute(effectiveCall, toolSignal, { permissionApproved });
    } catch (err) {
      if (toolTimeoutCtrl.signal.aborted) {
        result = {
          content: `[TIMEOUT] Tool exceeded ${toolTimeoutLabel}`,
          isError: true,
        };
        toolTimedOut = true;
      } else {
        result = {
          content: `Tool execution failed: ${String(err)}`,
          isError: true,
        };
      }
    } finally {
      clearTimeout(toolTimer);
      cancelToolRace();
    }

    // Both deadlines join one AbortSignal for the tool, but only run-signal
    // cancellation is fatal. Convert the loop's own deadline back to a
    // recoverable tool error after the executor has settled cooperative
    // cancellation. An external run abort always takes precedence.
    if (
      toolTimeoutCtrl.signal.aborted &&
      cfg.signal?.aborted !== true &&
      result.isError &&
      (result.metadata?.aborted === true || result.error?.kind === "aborted")
    ) {
      const message = `[TIMEOUT] Tool exceeded ${toolTimeoutLabel}`;
      result = {
        ...result,
        content: message,
        error: {
          ...result.error,
          kind: "timeout",
          message,
          retryable: false,
          fatal_to_loop: false,
        },
        metadata: { ...result.metadata, aborted: false, fatal_to_loop: false },
      };
      toolTimedOut = true;
    }

    // Tool timeout is final — never auto-retry.
    // Shell commands and other side-effecting tools must not re-execute
    // silently; a timeout result is clean evidence the user can act on.
    if (toolTimedOut) {
      const timedOutDurationMs = runtime.now() - started;
      toolSpan?.setAttributes({
        "dirgha.tool.duration_ms": timedOutDurationMs,
        "dirgha.tool.is_error": true,
      });
      toolSpan?.setStatus("STATUS_CODE_ERROR", "tool timed out");
      toolSpan?.end();
      events.emit({
        type: "error",
        message: `Tool "${call.name}" timed out after ${toolTimeoutLabel}`,
        retryable: false,
      });
      events.emit({
        type: "tool_exec_end",
        id: call.id,
        output: result.content,
        isError: result.isError,
        durationMs: timedOutDurationMs,
        ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
      });
      repeatGuard?.observeResult({ ...call, input }, result);
      return { call: { ...call, input }, result };
    }

    const durationMs = runtime.now() - started;
    if (sandboxCall) {
      budget?.recordSandboxMs(durationMs);
    }
    // Post-tool caps (tool calls, tokens, cost, sandbox time) apply to every
    // tool, not only sandboxed ones; skipping this let non-sandbox calls hit
    // the loop-level stop without a BudgetViolation, escalation, or audit.
    const postToolViolation = budget?.check("post_tool") ?? null;
    if (postToolViolation) violation = violation ?? postToolViolation;
    let afterResult: ToolResult = result!;
    try {
      afterResult =
        (await cfg.hooks?.afterToolCall?.({ ...call, input }, result!)) ??
        result!;
    } catch (hookErr) {
      console.error(
        `[agent-loop] afterToolCall hook threw for tool ${call.name}:`,
        hookErr,
      );
    }
    result = afterResult;
    toolSpan?.setAttributes({
      "dirgha.tool.duration_ms": durationMs,
      "dirgha.tool.is_error": result.isError === true,
    });
    if (result.isError) {
      toolSpan?.setStatus("STATUS_CODE_ERROR");
    }
    toolSpan?.end();
    events.emit({
      type: "tool_exec_end",
      id: call.id,
      output: result.content,
      isError: result.isError,
      durationMs,
      ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
    });
    repeatGuard?.observeResult({ ...call, input }, result);

    return { call: { ...call, input }, result };
  };

  if (cfg.toolConcurrency === "parallel" && toolUses.length > 1) {
    const settled = await Promise.allSettled(toolUses.map(run));
    const results = settled.map((r, i) =>
      r.status === "fulfilled"
        ? r.value
        : {
            // Preserve original call so toolUseId in the next API message is non-empty.
            call: toolUses[i]!,
            result: {
              content: `Tool execution failed: ${String(r.reason)}`,
              isError: true,
            },
          },
    );
    return {
      results,
      ...(violation ? { budgetViolation: violation } : {}),
      ...(repeatFuse ? { repeatFuse } : {}),
    };
  }
  const out: Array<{ call: ToolCall; result: ToolResult }> = [];
  for (let i = 0; i < toolUses.length; i++) {
    const u = toolUses[i]!;
    if (violation) {
      out.push(blockedResult(u, u.input, violation));
      continue;
    }
    out.push(await run(u));
  }
  return {
    results: out,
    ...(violation ? { budgetViolation: violation } : {}),
    ...(repeatFuse ? { repeatFuse } : {}),
  };
}

/**
 * Persist a hard budget stop: append a checkpoint/progress marker to the
 * session, snapshot the conversation, and emit an escalation/audit entry.
 */
async function recordBudgetEscalation(
  cfg: AgentLoopConfig,
  violation: BudgetViolation,
  history: Message[],
  budget: RunBudget | null,
  runId: string,
  options: { snapshot?: boolean } = {},
): Promise<void> {
  const snapshot = budget?.snapshot();
  const ts = new Date().toISOString();
  if (cfg.session) {
    try {
      await cfg.session.append({
        type: "system",
        ts,
        event: "budget_exceeded",
        data: {
          ...violation,
          runId,
          sessionId: cfg.sessionId,
          ...(snapshot ? { usage: snapshot } : {}),
        },
      });
    } catch {
      // Checkpoint persistence is best-effort; the kill still stands.
    }
    if (options.snapshot !== false) {
      try {
        await cfg.session.writeSnapshot(history);
      } catch {
        // Best-effort snapshot.
      }
    }
  }
  const entry = {
    ts,
    kind: "escalation",
    actor: cfg.sessionId,
    summary: violation.message,
    reason: "budget_cap",
    cap: violation.cap,
    capKind: violation.kind,
    limit: violation.limit,
    used: violation.used,
    phase: violation.phase,
    runId,
    ...(snapshot ? { usage: snapshot } : {}),
  };
  try {
    if (cfg.auditSink) {
      await cfg.auditSink(entry);
    } else {
      await appendAudit(entry);
    }
  } catch {
    // Audit/escalation emission must never turn a clean budget stop into a crash.
  }
}

function approvalBlockMessage(
  toolName: string,
  reason: string | undefined,
  promptAvailable: boolean,
): string {
  const why = `approval is required${reason ? ` (${reason})` : ""}`;
  const enable =
    `To enable it, run interactively so the approval prompt can be shown, ` +
    `use --yolo (or /mode yolo in the TUI), or add "${toolName}" to ` +
    `autoApproveTools in ~/.dirgha/config.json.`;
  return promptAvailable
    ? `[MODE BLOCK] ${toolName} was not approved: ${why}. ${enable}`
    : `[MODE BLOCK] ${toolName} was blocked immediately: ${why}, but no approval prompt is available in this run. ${enable}`;
}

function truncateForSummary(input: unknown, max = 160): string {
  let s: string;
  try {
    s = typeof input === "string" ? input : JSON.stringify(input);
  } catch {
    s = String(input);
  }
  return s.length <= max ? s : s.slice(0, max - 1) + "\u2026";
}

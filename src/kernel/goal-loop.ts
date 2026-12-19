/**
 * Goal loop: drive one objective to completion with durable goal state.
 *
 * `runGoalLoop` is a thin orchestration wrapper around `runAgentLoop`. Each
 * continuation is one agent-loop run; cumulative usage and counters are
 * tracked across continuations so token/time/step/tool-call budgets apply to
 * the whole goal rather than to a single continuation.
 *
 * State is persisted through the existing session log as `goal_state` system
 * entries. Kernel-emitted `goal_checkpoint` and `escalation` entries (and the
 * matching stream events) remain the resumable source of truth when a loop
 * stops on a detector or a cap. A goal that stalls across continuations emits
 * its own `escalation` event and artifact instead of hanging silently.
 */

import { runAgentLoop, type AgentLoopConfig } from "./agent-loop.js";
import type {
  AgentResult,
  EscalationArtifact,
  LoopBudget,
  LoopCheckpoint,
  LoopProgress,
  Message,
  StopReason,
  UsageTotal,
} from "./types.js";

export type GoalLoopStatus =
  | "active"
  | "paused"
  | "blocked"
  | "budget_limited"
  | "complete";

export interface GoalLoopState {
  schema: "dirgha.goal-state/1";
  goalId: string;
  sessionId: string;
  objective: string;
  status: GoalLoopStatus;
  continuations: number;
  maxContinuations: number;
  stalledContinuations: number;
  stallLimit: number;
  turns: number;
  toolCalls: number;
  usage: UsageTotal;
  createdAt: string;
  updatedAt: string;
  lastStopReason?: StopReason;
  checkpointId?: string;
  escalation?: EscalationArtifact;
}

export interface GoalCheckContext {
  state: GoalLoopState;
  messages: Message[];
  result: AgentResult;
}

export interface GoalCheckOutcome {
  passed: boolean;
  reason?: string;
}

export interface GoalLoopConfig extends Omit<AgentLoopConfig, "messages" | "budget"> {
  objective: string;
  goalId?: string;
  /** Starting transcript. Defaults to a single user message with the objective. */
  initialMessages?: Message[];
  /** Resume from a previously persisted state (must match sessionId). */
  resumeState?: GoalLoopState;
  budget?: LoopBudget;
  /** Maximum continuation runs before the goal waits for the user. */
  maxContinuations?: number;
  /** Consecutive no-progress continuations before the goal stalls. */
  stallLimit?: number;
  /** Optional completion check run after each continuation. */
  check?: (ctx: GoalCheckContext) => Promise<GoalCheckOutcome> | GoalCheckOutcome;
  /** Prompt appended between failed check continuations. */
  continuationPrompt?: (state: GoalLoopState) => string;
  /** Optional observer invoked whenever goal state is persisted. */
  onGoalState?: (state: GoalLoopState) => void | Promise<void>;
}

export interface GoalLoopResult {
  state: GoalLoopState;
  result: AgentResult;
  messages: Message[];
}

function emptyUsage(): UsageTotal {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
}

function addUsage(a: UsageTotal, b: UsageTotal): UsageTotal {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    costUsd: a.costUsd + b.costUsd,
  };
}

function remainingBudget(
  budget: LoopBudget | undefined,
  state: GoalLoopState,
  elapsedMs: number,
): LoopBudget | undefined {
  if (!budget) return undefined;
  const remaining = (limit: number | undefined, used: number): number | undefined =>
    limit === undefined ? undefined : Math.max(0, limit - used);
  const out: LoopBudget = {};
  const maxTokens = remaining(
    budget.maxTokens,
    state.usage.inputTokens + state.usage.outputTokens,
  );
  if (maxTokens !== undefined) out.maxTokens = maxTokens;
  const maxInputTokens = remaining(budget.maxInputTokens, state.usage.inputTokens);
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens;
  const maxOutputTokens = remaining(budget.maxOutputTokens, state.usage.outputTokens);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const maxCostUsd = remaining(budget.maxCostUsd, state.usage.costUsd);
  if (maxCostUsd !== undefined) out.maxCostUsd = maxCostUsd;
  const maxSteps = remaining(budget.maxSteps, state.turns);
  if (maxSteps !== undefined) out.maxSteps = maxSteps;
  const maxToolCalls = remaining(budget.maxToolCalls, state.toolCalls);
  if (maxToolCalls !== undefined) out.maxToolCalls = maxToolCalls;
  const maxWallClockMs = remaining(budget.maxWallClockMs, elapsedMs);
  if (maxWallClockMs !== undefined) out.maxWallClockMs = maxWallClockMs;
  return out;
}

export async function runGoalLoop(cfg: GoalLoopConfig): Promise<GoalLoopResult> {
  const clock = cfg.clock ?? (() => Date.now());
  const startedAt = clock();
  const maxContinuations = Math.max(1, cfg.maxContinuations ?? 20);
  const stallLimit = Math.max(1, cfg.stallLimit ?? 3);
  const goalId = cfg.resumeState?.goalId ?? cfg.goalId ?? `goal-${cfg.sessionId}`;
  const createdAt = new Date(startedAt).toISOString();
  const state: GoalLoopState = cfg.resumeState
    ? {
        ...cfg.resumeState,
        status: cfg.resumeState.status === "complete" ? "complete" : "active",
        maxContinuations,
        stallLimit,
      }
    : {
        schema: "dirgha.goal-state/1",
        goalId,
        sessionId: cfg.sessionId,
        objective: cfg.objective,
        status: "active",
        continuations: 0,
        maxContinuations,
        stalledContinuations: 0,
        stallLimit,
        turns: 0,
        toolCalls: 0,
        usage: emptyUsage(),
        createdAt,
        updatedAt: createdAt,
      };

  let messages: Message[] =
    cfg.initialMessages && cfg.initialMessages.length > 0
      ? [...cfg.initialMessages]
      : [{ role: "user", content: cfg.objective }];

  const progressSnapshot = (): LoopProgress => ({
    turnCount: state.turns,
    stepCount: state.turns,
    toolCallCount: state.toolCalls,
    messageCount: messages.length,
    usage: { ...state.usage },
  });

  const persistState = async (): Promise<void> => {
    state.updatedAt = new Date(clock()).toISOString();
    if (cfg.session) {
      try {
        await cfg.session.append({
          type: "system",
          ts: state.updatedAt,
          event: "goal_state",
          data: { ...state, usage: { ...state.usage } },
        });
      } catch {
        /* state persistence is best-effort */
      }
    }
    try {
      await cfg.onGoalState?.(state);
    } catch {
      /* observer errors must not stop the goal loop */
    }
  };

  const escalateGoalStall = async (
    trigger: string,
    reason: string,
    message: string,
  ): Promise<void> => {
    const at = new Date(clock()).toISOString();
    const checkpointId = `goal-${state.goalId}-c${state.continuations}`;
    const checkpoint: LoopCheckpoint = {
      schema: "dirgha.goal-checkpoint/1",
      checkpointId,
      sessionId: cfg.sessionId,
      createdAt: at,
      reason: "loop",
      trigger,
      detail: reason,
      resumable: true,
      progress: progressSnapshot(),
    };
    if (cfg.session) {
      try {
        await cfg.session.append({
          type: "system",
          ts: at,
          event: "goal_checkpoint",
          data: { ...checkpoint },
        });
        await cfg.session.writeSnapshot(messages);
      } catch {
        /* best-effort */
      }
    }
    cfg.events.emit({
      type: "checkpoint_saved",
      sessionId: cfg.sessionId,
      checkpointId,
      reason: "loop",
      trigger,
      turnCount: state.turns,
      stepCount: state.turns,
      toolCallCount: state.toolCalls,
      messageCount: messages.length,
    });
    const artifact: EscalationArtifact = {
      schema: "dirgha.goal-escalation/1",
      id: `esc-${cfg.sessionId}-c${state.continuations}`,
      sessionId: cfg.sessionId,
      createdAt: at,
      kind: "stall",
      trigger,
      reason,
      message,
      resumable: true,
      checkpointId,
      progress: progressSnapshot(),
      resumeHint: `Resume with dirgha resume ${cfg.sessionId} (checkpoint ${checkpointId})`,
    };
    if (cfg.session) {
      try {
        await cfg.session.append({
          type: "system",
          ts: at,
          event: "escalation",
          data: { ...artifact },
        });
      } catch {
        /* best-effort */
      }
    }
    cfg.events.emit({ type: "escalation", sessionId: cfg.sessionId, artifact });
    try {
      await cfg.onEscalation?.(artifact);
    } catch {
      /* sink errors must not mask the escalation */
    }
    state.checkpointId = checkpointId;
    state.escalation = artifact;
  };

  let lastResult: AgentResult = {
    messages,
    usage: emptyUsage(),
    stopReason: "end_turn",
    turnCount: 0,
    sessionId: cfg.sessionId,
    stepCount: 0,
    toolCallCount: 0,
  };

  await persistState();

  for (let continuation = 0; continuation < maxContinuations; continuation++) {
    if (state.status !== "active") break;
    const beforeToolCalls = state.toolCalls;
    const elapsedMs = Math.max(0, clock() - startedAt);
    const budget = remainingBudget(cfg.budget, state, elapsedMs);
    const result = await runAgentLoop({
      ...cfg,
      messages,
      ...(budget !== undefined ? { budget } : {}),
    });
    lastResult = result;
    messages = result.messages;
    state.continuations += 1;
    state.turns += result.turnCount;
    state.toolCalls += result.toolCallCount ?? 0;
    state.usage = addUsage(state.usage, result.usage);
    state.lastStopReason = result.stopReason;
    if (result.checkpoint) state.checkpointId = result.checkpoint.checkpointId;
    if (result.escalation) state.escalation = result.escalation;
    const madeProgress = state.toolCalls > beforeToolCalls;

    if (result.stopReason === "loop") {
      state.status = "blocked";
      await persistState();
      break;
    }
    if (result.stopReason === "budget") {
      state.status = "budget_limited";
      await persistState();
      break;
    }
    if (result.stopReason === "error" || result.stopReason === "aborted") {
      state.status = "blocked";
      await persistState();
      break;
    }

    let checkPassed: boolean;
    let checkReason: string | undefined;
    if (cfg.check) {
      const outcome = await cfg.check({ state, messages, result });
      checkPassed = outcome.passed;
      checkReason = outcome.reason;
    } else {
      // Without an explicit check, a clean end_turn means the agent believes
      // the objective is finished; max_turns continues toward the goal.
      checkPassed = result.stopReason === "end_turn";
      checkReason = checkPassed ? undefined : "continuation limit reached";
    }

    if (checkPassed) {
      state.status = "complete";
      await persistState();
      break;
    }

    if (madeProgress) {
      state.stalledContinuations = 0;
    } else {
      state.stalledContinuations += 1;
    }
    if (state.stalledContinuations >= stallLimit) {
      state.status = "blocked";
      const reason =
        checkReason ??
        `no progress across ${state.stalledContinuations} continuations`;
      await escalateGoalStall(
        "no_progress_continuations",
        reason,
        `Goal stalled after ${state.continuations} continuations: ${reason}`,
      );
      await persistState();
      break;
    }

    if (continuation === maxContinuations - 1) {
      state.status = "blocked";
      await persistState();
      break;
    }

    const nextPrompt = cfg.continuationPrompt
      ? cfg.continuationPrompt(state)
      : `Continue working toward the goal: ${cfg.objective}\n` +
        (checkReason ? `Previous check: ${checkReason}\n` : "") +
        "Take concrete action toward the goal, or report what is blocking you.";
    messages = [...messages, { role: "user", content: nextPrompt }];
    await persistState();
  }

  if (state.status === "active") {
    state.status = "blocked";
    await persistState();
  }

  return { state, result: lastResult, messages };
}

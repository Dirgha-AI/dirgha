/**
 * Per-run budget caps enforced as hard stops.
 *
 * The agent loop calls `checkProviderRequest()` before every provider call
 * and `checkToolCall()` before every tool call. When a cap is reached the
 * loop stops at the cap with a named reason, persists a checkpoint, and
 * emits an escalation/audit entry instead of issuing another request.
 *
 * Omitted caps are unlimited. An explicit cap of 0 allows zero usage and
 * therefore trips before the first matching action.
 */

export type BudgetCapKind =
  | "tokens"
  | "input_tokens"
  | "output_tokens"
  | "cost_usd"
  | "tool_calls"
  | "sandbox_calls"
  | "sandbox_ms";

export type BudgetPhase =
  | "provider_request"
  | "tool_call"
  | "post_provider"
  | "post_tool";

export interface RunBudgetCaps {
  /** Total input + output tokens across the run. */
  maxTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** Estimated USD spend across the run. */
  maxCostUsd?: number;
  /** Total tool calls across the run. */
  maxToolCalls?: number;
  /** Sandboxed tool calls across the run. */
  maxSandboxCalls?: number;
  /** Cumulative sandbox execution time in milliseconds. */
  maxSandboxMs?: number;
  /** Model steps executed by the loop (enforced by the kernel loop caps). */
  maxSteps?: number;
  /** Wall-clock milliseconds since the loop started (kernel loop caps). */
  maxWallClockMs?: number;
}

export interface BudgetViolation {
  kind: BudgetCapKind;
  /** Named cap that tripped, e.g. "max_tokens". */
  cap: string;
  limit: number;
  used: number;
  phase: BudgetPhase;
  message: string;
}

export interface BudgetSnapshot {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  toolCalls: number;
  sandboxCalls: number;
  sandboxMs: number;
}

export interface UsageDelta {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  costUsd?: number;
}

export interface ToolCallDelta {
  /** True when the call executes in the sandbox (shell/host/browser/...). */
  sandbox?: boolean;
  sandboxMs?: number;
}

function sanitizeNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function capLimit(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

interface Used {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  toolCalls: number;
  sandboxCalls: number;
  sandboxMs: number;
}

export class RunBudget {
  private readonly caps: RunBudgetCaps;
  private readonly used: Used = {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    toolCalls: 0,
    sandboxCalls: 0,
    sandboxMs: 0,
  };

  constructor(caps: RunBudgetCaps) {
    this.caps = caps;
  }

  get capsSnapshot(): RunBudgetCaps {
    return { ...this.caps };
  }

  recordUsage(delta: UsageDelta): BudgetSnapshot {
    this.used.inputTokens += sanitizeNumber(delta.inputTokens);
    this.used.outputTokens += sanitizeNumber(delta.outputTokens);
    this.used.cachedTokens += sanitizeNumber(delta.cachedTokens);
    this.used.costUsd += sanitizeNumber(delta.costUsd);
    return this.snapshot();
  }

  recordToolCall(delta: ToolCallDelta = {}): BudgetSnapshot {
    this.used.toolCalls += 1;
    if (delta.sandbox) {
      this.used.sandboxCalls += 1;
      this.used.sandboxMs += sanitizeNumber(delta.sandboxMs);
    }
    return this.snapshot();
  }

  recordSandboxMs(ms: number): BudgetSnapshot {
    this.used.sandboxMs += sanitizeNumber(ms);
    return this.snapshot();
  }

  snapshot(): BudgetSnapshot {
    return {
      inputTokens: this.used.inputTokens,
      outputTokens: this.used.outputTokens,
      cachedTokens: this.used.cachedTokens,
      totalTokens: this.used.inputTokens + this.used.outputTokens,
      costUsd: this.used.costUsd,
      toolCalls: this.used.toolCalls,
      sandboxCalls: this.used.sandboxCalls,
      sandboxMs: this.used.sandboxMs,
    };
  }

  /** Check every cap. Returns the first violation in a deterministic order. */
  check(phase: BudgetPhase): BudgetViolation | null {
    const totalTokens = this.used.inputTokens + this.used.outputTokens;
    return (
      this.trip("tokens", "max_tokens", this.caps.maxTokens, totalTokens, phase) ??
      this.trip(
        "input_tokens",
        "max_input_tokens",
        this.caps.maxInputTokens,
        this.used.inputTokens,
        phase,
      ) ??
      this.trip(
        "output_tokens",
        "max_output_tokens",
        this.caps.maxOutputTokens,
        this.used.outputTokens,
        phase,
      ) ??
      this.trip("cost_usd", "max_cost_usd", this.caps.maxCostUsd, this.used.costUsd, phase) ??
      this.trip(
        "tool_calls",
        "max_tool_calls",
        this.caps.maxToolCalls,
        this.used.toolCalls,
        phase,
      ) ??
      this.trip(
        "sandbox_calls",
        "max_sandbox_calls",
        this.caps.maxSandboxCalls,
        this.used.sandboxCalls,
        phase,
      ) ??
      this.trip(
        "sandbox_ms",
        "max_sandbox_ms",
        this.caps.maxSandboxMs,
        this.used.sandboxMs,
        phase,
      )
    );
  }

  /** Hard check before a provider request. */
  checkProviderRequest(): BudgetViolation | null {
    return this.check("provider_request");
  }

  /**
   * Hard check before a tool call. Sandbox-only caps trip only for sandboxed
   * tools; token/cost/global tool caps always apply.
   */
  checkToolCall(sandbox = false): BudgetViolation | null {
    const totalTokens = this.used.inputTokens + this.used.outputTokens;
    return (
      this.trip("tokens", "max_tokens", this.caps.maxTokens, totalTokens, "tool_call") ??
      this.trip(
        "input_tokens",
        "max_input_tokens",
        this.caps.maxInputTokens,
        this.used.inputTokens,
        "tool_call",
      ) ??
      this.trip(
        "output_tokens",
        "max_output_tokens",
        this.caps.maxOutputTokens,
        this.used.outputTokens,
        "tool_call",
      ) ??
      this.trip(
        "cost_usd",
        "max_cost_usd",
        this.caps.maxCostUsd,
        this.used.costUsd,
        "tool_call",
      ) ??
      this.trip(
        "tool_calls",
        "max_tool_calls",
        this.caps.maxToolCalls,
        this.used.toolCalls,
        "tool_call",
      ) ??
      (sandbox
        ? this.trip(
            "sandbox_calls",
            "max_sandbox_calls",
            this.caps.maxSandboxCalls,
            this.used.sandboxCalls,
            "tool_call",
          ) ??
          this.trip(
            "sandbox_ms",
            "max_sandbox_ms",
            this.caps.maxSandboxMs,
            this.used.sandboxMs,
            "tool_call",
          )
        : null)
    );
  }

  private trip(
    kind: BudgetCapKind,
    cap: string,
    rawLimit: number | undefined,
    used: number,
    phase: BudgetPhase,
  ): BudgetViolation | null {
    const limit = capLimit(rawLimit);
    if (limit === undefined) return null;
    if (used < limit) return null;
    return {
      kind,
      cap,
      limit,
      used,
      phase,
      message: `Run budget cap exceeded: ${cap} (used ${used}, limit ${limit}) at ${phase}`,
    };
  }
}

/** Tools that execute through the sandboxed execution tier by default. */
export const DEFAULT_SANDBOX_TOOL_NAMES: readonly string[] = [
  "shell",
  "host_exec",
  "browser",
];

export function isSandboxTool(
  toolName: string,
  extraNames?: readonly string[],
): boolean {
  if (extraNames?.includes(toolName)) return true;
  return DEFAULT_SANDBOX_TOOL_NAMES.includes(toolName);
}

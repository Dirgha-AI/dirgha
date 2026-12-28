/**
 * Unified loop guard. Replaces the dual mechanism of LoopDetector
 * (output stagnation + identical tool calls) plus REFUSAL_ABORT_THRESHOLD
 * (identical refused tool calls) that previously lived in agent-loop.ts.
 *
 * Detects six loop patterns:
 *   1. Same tool + identical args called >= maxRepeatedToolCalls times.
 *   2. Same tool + args + result.isError=true >= maxIdenticalRefusals times.
 *   3. Identical error text returned >= maxIdenticalErrors times, regardless
 *      of which tool/args produced it.
 *   4. Same tool + args + content-prefix repeated >= maxIdenticalContentRepeats times.
 *   5. Assistant output hash unchanged for >= maxTurnsWithoutProgress turns.
 *   6. Consecutive turns with no successful tool call >= maxNoProgressTurns.
 */

import type { Message, ToolCall, ToolResult, LoopPattern } from '../kernel/types.js';

export interface LoopGuardConfig {
  maxRepeatedToolCalls: number;
  maxTurnsWithoutProgress: number;
  maxIdenticalRefusals: number;
  maxIdenticalContentRepeats: number;
  contentPrefixLen: number;
  /** Identical error text across any tool call, independent of call args. */
  maxIdenticalErrors: number;
  /** Consecutive turns where no tool call succeeded. */
  maxNoProgressTurns: number;
}

/**
 * Built-in thresholds. The identical-failure thresholds are deliberately
 * above a normal test-fix-retest loop (edit, run the same failing command,
 * see a different error, edit again): a model that is making progress must
 * not be aborted after two runs of the same command. A true loop — the same
 * failing call or identical error text repeated without progress — still
 * trips at 6–8 repeats, and `no_progress_turns` still stops a run whose tool
 * calls all fail six turns in a row.
 */
export const DEFAULT_LOOP_GUARD_CONFIG: LoopGuardConfig = {
  maxRepeatedToolCalls: 8,
  maxTurnsWithoutProgress: 3,
  maxIdenticalRefusals: 6,
  maxIdenticalContentRepeats: 6,
  contentPrefixLen: 200,
  maxIdenticalErrors: 6,
  maxNoProgressTurns: 6,
};

/**
 * Merge caller overrides over the defaults. Non-positive or non-finite
 * values are ignored so a bad flag/env value cannot disable the guard or
 * make it trip on the first call.
 */
export function resolveLoopGuardConfig(
  overrides: Partial<LoopGuardConfig> | undefined,
): LoopGuardConfig {
  const out: LoopGuardConfig = { ...DEFAULT_LOOP_GUARD_CONFIG };
  if (!overrides) return out;
  for (const key of Object.keys(DEFAULT_LOOP_GUARD_CONFIG) as Array<keyof LoopGuardConfig>) {
    const value = overrides[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out[key] = Math.floor(value);
    }
  }
  return out;
}

/**
 * Stable JSON stringify with sorted keys. Used so identical args with
 * different key order produce the same dedupe key.
 */
function stableStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = keys.map((k) => '"' + k + '":' + stableStringify((value as Record<string, unknown>)[k]));
  return '{' + pairs.join(',') + '}';
}

export class StableLoopGuard {
  private readonly config: LoopGuardConfig;
  private toolCallHistory = new Map<string, number>();
  private refusalHistory = new Map<string, number>();
  private errorHistory = new Map<string, number>();
  private contentRefusalHistory = new Map<string, number>();
  private turnsWithoutProgress = 0;
  private noProgressTurns = 0;
  private lastOutputHash: string | null = null;
  private lastTriggeredReason: string | null = null;
  private lastPattern: LoopPattern | null = null;

  constructor(config: Partial<LoopGuardConfig> = {}) {
    this.config = resolveLoopGuardConfig(config);
  }

  /**
   * Record one observed tool call and its result.
   * Increments the relevant counters and updates the stagnation hash.
   */
  observe(call: ToolCall, result: ToolResult): void {
    const callObj = (call ?? {}) as Partial<ToolCall>;
    const callName = typeof callObj.name === 'string' && callObj.name.length > 0
      ? callObj.name
      : 'unknown';
    const argsKey = stableStringify(callObj.input ?? {});
    const callKey = `${callName}:${argsKey}`;
    this.toolCallHistory.set(callKey, (this.toolCallHistory.get(callKey) ?? 0) + 1);

    const resultObj = (result ?? {}) as Partial<ToolResult>;
    if (resultObj.isError === true) {
      this.refusalHistory.set(callKey, (this.refusalHistory.get(callKey) ?? 0) + 1);
      const content =
        typeof resultObj.content === 'string'
          ? resultObj.content
          : JSON.stringify(resultObj.content ?? '');
      const prefix = content.slice(0, this.config.contentPrefixLen);
      const contentKey = `${callKey}:${prefix}`;
      this.contentRefusalHistory.set(
        contentKey,
        (this.contentRefusalHistory.get(contentKey) ?? 0) + 1,
      );
      // Error text is tracked independently of the call signature so a model
      // that cycles through different tools but keeps hitting the same error
      // is still detected as stuck.
      const errorKey = prefix.trim().length > 0 ? prefix : callKey;
      this.errorHistory.set(errorKey, (this.errorHistory.get(errorKey) ?? 0) + 1);
    }
  }

  /**
   * Record one observed assistant message. Used for output-stagnation detection.
   * Hash is the first contentPrefixLen chars of the message content.
   */
  observeMessage(message: Message | undefined): void {
    if (!message) return;
    const content = (message as Partial<Message>).content;
    let text: string;
    if (typeof content === 'string') {
      text = content;
    } else if (content === undefined || content === null) {
      text = '';
    } else {
      try { text = JSON.stringify(content); } catch { text = ''; }
    }
    const hash = text.slice(0, this.config.contentPrefixLen);
    if (this.lastOutputHash === hash) {
      this.turnsWithoutProgress += 1;
    } else {
      this.lastOutputHash = hash;
      this.turnsWithoutProgress = 1;
    }
  }

  /**
   * Record whether a turn made progress. A turn counts as progressed when at
   * least one tool call succeeded (or the caller observed new evidence).
   */
  observeTurnProgress(progressed: boolean): void {
    if (progressed) {
      this.noProgressTurns = 0;
    } else {
      this.noProgressTurns += 1;
    }
  }

  /**
   * Returns true if any loop pattern has crossed its threshold.
   * Side effect: caches the reason/pattern for the next accessor call.
   */
  isLoopDetected(): boolean {
    for (const [key, n] of this.toolCallHistory) {
      if (n >= this.config.maxRepeatedToolCalls) {
        this.lastTriggeredReason = `repeated_tool_call: ${key} (${n}x)`;
        this.lastPattern = 'repeated_tool_call';
        return true;
      }
    }
    for (const [key, n] of this.refusalHistory) {
      if (n >= this.config.maxIdenticalRefusals) {
        this.lastTriggeredReason = `repeated_refusal: ${key} (${n}x)`;
        this.lastPattern = 'repeated_refusal';
        return true;
      }
    }
    for (const [key, n] of this.errorHistory) {
      if (n >= this.config.maxIdenticalErrors) {
        this.lastTriggeredReason = `repeated_error: ${key} (${n}x)`;
        this.lastPattern = 'repeated_error';
        return true;
      }
    }
    for (const [key, n] of this.contentRefusalHistory) {
      if (n >= this.config.maxIdenticalContentRepeats) {
        this.lastTriggeredReason = `repeated_content: ${key} (${n}x)`;
        this.lastPattern = 'repeated_content';
        return true;
      }
    }
    if (this.turnsWithoutProgress >= this.config.maxTurnsWithoutProgress) {
      this.lastTriggeredReason = `output_stagnation: ${this.turnsWithoutProgress} turns without progress`;
      this.lastPattern = 'output_stagnation';
      return true;
    }
    if (this.noProgressTurns >= this.config.maxNoProgressTurns) {
      this.lastTriggeredReason = `no_progress_turns: ${this.noProgressTurns} turns without a successful tool call`;
      this.lastPattern = 'no_progress_turns';
      return true;
    }
    return false;
  }

  /**
   * Returns the reason for the most recent loop detection, or null if not loop.
   */
  reason(): string | null {
    return this.isLoopDetected() ? this.lastTriggeredReason : null;
  }

  /** Pattern for the most recent loop detection, or null if not in a loop. */
  pattern(): LoopPattern | null {
    return this.isLoopDetected() ? this.lastPattern : null;
  }

  /**
   * Reset all state. Called between user prompts so loops don't carry across.
   */
  reset(): void {
    this.toolCallHistory.clear();
    this.refusalHistory.clear();
    this.errorHistory.clear();
    this.contentRefusalHistory.clear();
    this.turnsWithoutProgress = 0;
    this.noProgressTurns = 0;
    this.lastOutputHash = null;
    this.lastTriggeredReason = null;
    this.lastPattern = null;
  }
}

/**
 * Legacy alias for backward compat with existing code that imports LoopDetector.
 * The old LoopDetector had different methods (track, isLoopDetected, reason, reset)
 * but the same semantic intent. New code should use StableLoopGuard directly.
 */
export { StableLoopGuard as LoopDetector };

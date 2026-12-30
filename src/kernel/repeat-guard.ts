/**
 * Cross-turn repeat guard.
 *
 * A model stuck in a cycle often re-issues the same read-only call and gets
 * the same output back, turn after turn. The existing loop guard only aborts
 * after 6–8 identical calls; this guard notices earlier, steers the model
 * with a nudge at the third identical result, blocks the fourth duplicate
 * call outright, and fuses the run after eight blocked calls. A successful
 * edit or write resets the streak because the workspace changed.
 *
 * Every nudge, block and fuse is emitted through the audit sink so nothing
 * happens silently. Modes:
 *   - "enforce" (default): nudge, block, fuse
 *   - "observe": audit only, never block or nudge
 *   - "off": disabled
 * `DIRGHA_REPEAT_GUARD=off|observe` overrides the default.
 */

import { createHash } from "node:crypto";
import type { ToolCall, ToolResult } from "./types.js";

export type RepeatGuardMode = "off" | "observe" | "enforce";

export interface RepeatGuardEvent {
  action: "nudge" | "block" | "fuse" | "observe";
  rule: "uniform_streak" | "run_total" | "escalation" | "timeout" | "duplicate_block";
  tool: string;
  key: string;
  count: number;
  summary: string;
}

export interface RepeatGuardOptions {
  mode?: RepeatGuardMode;
  /** Consecutive identical-output results before a nudge (default 3). */
  nudgeAt?: number;
  /** Duplicate outputs seen before blocking the next identical call (default 3). */
  blockAfter?: number;
  /** Blocked calls for one key before fusing the run (default 8). */
  fuseAt?: number;
  /** Run-level total-call ladder that emits escalation nudges (default [32, 128]). */
  escalationLadder?: number[];
  /** Consecutive timeouts across tools before a nudge (default 2). */
  timeoutNudgeAt?: number;
}

export interface RepeatGuardCallDecision {
  action: "allow" | "block";
  fuse?: boolean;
  reason?: string;
}

interface KeyState {
  calls: number;
  uniformStreak: number;
  lastFingerprint: string | null;
  blocked: number;
  nudgedAt: number;
  firmNudged: boolean;
  escalations: Set<number>;
  staleEpoch: number;
}

const SHELL_TOOLS = new Set(["shell", "shell_bg"]);
const RESET_TOOLS = new Set(["fs_edit", "fs_write"]);
const EXEMPT_GIT = /^git\s+(status|log|diff|add|commit)(?:\s|$)/;
const EXEMPT_CD = /^cd\s+\S+$/;

function stableStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    "{" +
    keys.map((key) => JSON.stringify(key) + ":" + stableStringify(record[key])).join(",") +
    "}"
  );
}

/**
 * Replace numeric runs outside quoted strings with `#` so `pytest -k test_1`
 * and `pytest -k test_2` share a template key. Numbers inside a quoted
 * argument are data, not a counter, and stay intact.
 */
export function templateiseCommand(command: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < command.length && /[0-9]/.test(command[j]!)) j++;
      if (command[j] === "." && /[0-9]/.test(command[j + 1] ?? "")) {
        j++;
        while (j < command.length && /[0-9]/.test(command[j]!)) j++;
      }
      out += "#";
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Stable repeat key for a tool call (templateised for shell commands). */
export function repeatGuardKey(call: ToolCall): string {
  const input = (call.input ?? {}) as Record<string, unknown>;
  if (SHELL_TOOLS.has(call.name) && typeof input.command === "string") {
    return `${call.name}:${templateiseCommand(input.command)}`;
  }
  return `${call.name}:${stableStringify(input)}`;
}

/**
 * Git status/log/diff/add/commit calls are never counted as repeated work.
 * Only exempt when every shell segment is such a call (optionally prefixed by
 * `cd <dir>`), so `git add -A && npm test` still counts as real work.
 */
export function isRepeatGuardExempt(call: ToolCall): boolean {
  if (!SHELL_TOOLS.has(call.name)) return false;
  const command = (call.input as Record<string, unknown> | undefined)?.command;
  if (typeof command !== "string") return false;
  const segments = command
    .split(/&&|\|\||;|\|/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.every((segment) => EXEMPT_GIT.test(segment) || EXEMPT_CD.test(segment));
}

/** Fold volatile fragments (timestamps, ids, numbers, ansi) before hashing. */
export function fingerprintToolOutput(output: unknown): string {
  const raw = typeof output === "string" ? output : JSON.stringify(output ?? "");
  const normalised = raw
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(
      /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
      "<ts>",
    )
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    // Only fold numbers that carry a volatile unit (timings, sizes, counts
    // with %): bare integers such as "12 passed" must keep distinct outputs
    // distinct.
    .replace(/\b\d+(?:\.\d+)?\s?(?:(?:ms|s|sec|secs|m|min|h|kb|mb|gb|bytes)\b|%)/gi, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(normalised).digest("hex");
}

export function resolveRepeatGuardMode(
  configured?: RepeatGuardMode | boolean,
  env: string | undefined = process.env.DIRGHA_REPEAT_GUARD,
): RepeatGuardMode {
  if (configured === false || configured === "off") return "off";
  if (configured === true || configured === "enforce") return "enforce";
  if (configured === "observe") return "observe";
  const raw = (env ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "disabled") return "off";
  if (raw === "observe" || raw === "audit") return "observe";
  return "enforce";
}

export class RepeatGuard {
  readonly mode: RepeatGuardMode;
  private readonly nudgeAt: number;
  private readonly blockAfter: number;
  private readonly fuseAt: number;
  private readonly escalationLadder: number[];
  private readonly timeoutNudgeAt: number;
  private readonly onEvent?: (event: RepeatGuardEvent) => void;
  private readonly states = new Map<string, KeyState>();
  private readonly pendingNudges: string[] = [];
  private consecutiveTimeouts = 0;
  private timeoutsNudged = false;
  /** Incremented whenever a shell call succeeds: the workspace may have changed. */
  private shellEpoch = 0;

  constructor(
    options: RepeatGuardOptions = {},
    onEvent?: (event: RepeatGuardEvent) => void,
  ) {
    this.mode = options.mode ?? "enforce";
    this.nudgeAt = options.nudgeAt ?? 3;
    this.blockAfter = options.blockAfter ?? 3;
    this.fuseAt = options.fuseAt ?? 8;
    this.escalationLadder = options.escalationLadder ?? [32, 128];
    this.timeoutNudgeAt = options.timeoutNudgeAt ?? 2;
    this.onEvent = onEvent;
  }

  private stateFor(key: string): KeyState {
    let state = this.states.get(key);
    if (!state) {
      state = {
        calls: 0,
        uniformStreak: 0,
        lastFingerprint: null,
        blocked: 0,
        nudgedAt: 0,
        firmNudged: false,
        escalations: new Set(),
        staleEpoch: 0,
      };
      this.states.set(key, state);
    }
    return state;
  }

  private auditKey(key: string): string {
    return createHash("sha256").update(key).digest("hex").slice(0, 16);
  }

  private emit(event: RepeatGuardEvent): void {
    try {
      this.onEvent?.({ ...event, key: this.auditKey(event.key) });
    } catch {
      /* audit callbacks must never break the loop */
    }
  }

  private queueNudge(rule: RepeatGuardEvent["rule"], tool: string, key: string, count: number, message: string): void {
    this.pendingNudges.push(message);
    this.emit({ action: "nudge", rule, tool, key, count, summary: message });
  }

  /** Gate a tool call before it executes. */
  checkCall(call: ToolCall): RepeatGuardCallDecision {
    if (this.mode === "off" || isRepeatGuardExempt(call)) return { action: "allow" };
    const key = repeatGuardKey(call);
    const state = this.states.get(key);
    if (!state || state.uniformStreak < this.blockAfter || state.lastFingerprint === null) {
      return { action: "allow" };
    }
    if (state.staleEpoch < this.shellEpoch) {
      // A shell call ran since the last identical result, so the workspace may
      // have changed: let this read through to re-fingerprint its output.
      state.staleEpoch = this.shellEpoch;
      return { action: "allow" };
    }
    const summary = `${call.name} already returned the same output ${state.uniformStreak} times; blocked duplicate call`;
    if (this.mode === "observe") {
      this.emit({
        action: "observe",
        rule: "duplicate_block",
        tool: call.name,
        key,
        count: state.uniformStreak,
        summary,
      });
      return { action: "allow" };
    }
    state.blocked += 1;
    const fuse = state.blocked >= this.fuseAt;
    this.emit({
      action: fuse ? "fuse" : "block",
      rule: "duplicate_block",
      tool: call.name,
      key,
      count: state.blocked,
      summary: fuse
        ? `${summary}; fuse reached after ${state.blocked} blocked calls`
        : summary,
    });
    return {
      action: "block",
      ...(fuse ? { fuse: true } : {}),
      reason:
        `[repeat-guard] Blocked a repeated ${call.name} call that already returned identical output ` +
        `${state.uniformStreak} times. Change the command, use a different approach, or summarize what you have.`,
    };
  }

  /** Observe the result of an executed tool call. */
  observeResult(call: ToolCall, result: ToolResult): void {
    if (this.mode === "off") return;
    if (result.isError !== true && SHELL_TOOLS.has(call.name)) {
      this.shellEpoch += 1;
    }
    if (result.isError !== true && RESET_TOOLS.has(call.name)) {
      // The workspace changed: any later repeat starts a fresh streak.
      this.states.clear();
      this.consecutiveTimeouts = 0;
      this.timeoutsNudged = false;
      return;
    }
    if (isRepeatGuardExempt(call)) return;

    const content = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? "");
    if (result.isError === true && /timed?\s*out|timeout|stalled/i.test(content)) {
      this.consecutiveTimeouts += 1;
      if (this.consecutiveTimeouts >= this.timeoutNudgeAt && !this.timeoutsNudged) {
        this.timeoutsNudged = true;
        const message =
          `[repeat-guard] ${this.consecutiveTimeouts} tool calls timed out in a row. ` +
          `Try a shorter command, a longer timeout, or a different approach.`;
        if (this.mode === "enforce") {
          this.queueNudge("timeout", call.name, repeatGuardKey(call), this.consecutiveTimeouts, message);
        } else {
          this.emit({
            action: "observe",
            rule: "timeout",
            tool: call.name,
            key: repeatGuardKey(call),
            count: this.consecutiveTimeouts,
            summary: message,
          });
        }
      }
    } else if (result.isError !== true) {
      this.consecutiveTimeouts = 0;
      this.timeoutsNudged = false;
    }

    const key = repeatGuardKey(call);
    const state = this.stateFor(key);
    state.calls += 1;
    const fingerprint = fingerprintToolOutput(result.content);
    if (state.lastFingerprint === fingerprint) {
      state.uniformStreak += 1;
    } else {
      state.lastFingerprint = fingerprint;
      state.uniformStreak = 1;
      state.nudgedAt = 0;
      state.firmNudged = false;
      state.blocked = 0;
    }
    state.staleEpoch = this.shellEpoch;

    const enforce = this.mode === "enforce";
    const announce = (
      action: "nudge" | "observe",
      rule: RepeatGuardEvent["rule"],
      count: number,
      message: string,
    ): void => {
      if (enforce) this.queueNudge(rule, call.name, key, count, message);
      else this.emit({ action: "observe", rule, tool: call.name, key, count, summary: message });
    };

    if (state.uniformStreak >= this.nudgeAt && state.nudgedAt < state.uniformStreak) {
      state.nudgedAt = state.uniformStreak;
      announce(
        "nudge",
        "uniform_streak",
        state.uniformStreak,
        `[repeat-guard] ${call.name} returned the same output ${state.uniformStreak} times in a row. ` +
          `Stop repeating it: change the argument, try another approach, or summarize what you have.`,
      );
    }
    if (state.calls >= 8 && state.uniformStreak >= 3 && !state.firmNudged) {
      state.firmNudged = true;
      announce(
        "nudge",
        "run_total",
        state.calls,
        `[repeat-guard] This ${call.name} call has run ${state.calls} times with the same last outputs. ` +
          `If the last attempt did not change anything, do not run it again.`,
      );
    }
    for (const threshold of this.escalationLadder) {
      if (state.calls >= threshold && !state.escalations.has(threshold)) {
        state.escalations.add(threshold);
        announce(
          "nudge",
          "escalation",
          state.calls,
          `[repeat-guard] ${call.name} has now been called ${state.calls} times. ` +
            `Escalation threshold ${threshold} reached — reconsider the plan.`,
        );
      }
    }
  }

  /** Nudges queued since the last call; the loop injects them before the next model call. */
  drainNudges(): string[] {
    if (this.pendingNudges.length === 0) return [];
    return this.pendingNudges.splice(0, this.pendingNudges.length);
  }
}

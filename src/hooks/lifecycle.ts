/**
 * Lifecycle hooks: config normalization, bounded command execution, failure
 * policy, and audit logging.
 *
 * Canonical events:
 *   session_start · session_end · turn_end · pre_tool · post_tool
 *
 * Legacy config keys (`before_turn`, `after_turn`, `before_tool_call`,
 * `after_tool_call`) remain accepted and map onto the canonical events so
 * existing user configs keep working.
 *
 * Every hook command receives one JSON payload on stdin and runs with a
 * bounded timeout (default 10s, capped at 5 minutes). A hook that exits
 * non-zero, times out, or fails to spawn is a failure. What happens next is
 * deterministic:
 *
 *   fail_closed — the gated action is refused / the run is marked blocked
 *   warn        — the failure is logged to stderr and audited, then ignored
 *   ignore      — the failure is audited only
 *
 * Policy precedence:
 *   1. `team`, `enterprise`, `robotics`, and `safe-dev` profiles always
 *      fail closed (cannot be weakened by config or per-hook overrides).
 *   2. Per-hook `onFailure` override.
 *   3. Config-level `hooks.failurePolicy`.
 *   4. Event default for the `developer` profile: fail_closed for
 *      `session_start`, `pre_tool`, and `turn_start` (legacy `before_turn`);
 *      warn for `session_end`, `turn_end`, and `post_tool`.
 *
 * Every invocation (success or failure) is appended to the local audit log
 * as `kind: "hook"` with event, command, exit code, timeout flag, policy,
 * and outcome.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { DirghaProfile } from "../safety/modules-config.js";
import { safeEnvironment } from "../utils/env.js";

export type HookLifecycleEvent =
  | "session_start"
  | "session_end"
  | "turn_end"
  | "pre_tool"
  | "post_tool"
  /** Legacy `before_turn` maps here; kept for backwards compatibility. */
  | "turn_start";

export type HookFailurePolicy = "fail_closed" | "warn" | "ignore";

export interface HookEntryConfig {
  /** Executable + arguments, split on whitespace (no shell interpretation). */
  command: string;
  /** Timeout in milliseconds (alias: `timeoutMs`). Default 10_000. */
  timeout?: number;
  timeoutMs?: number;
  /** Optional regex matched against the tool name (pre_tool / post_tool). */
  matcher?: string;
  /** Per-hook failure policy override (clamped to fail_closed on strict profiles). */
  onFailure?: HookFailurePolicy;
}

export interface HooksConfig {
  session_start?: HookEntryConfig[];
  session_end?: HookEntryConfig[];
  turn_end?: HookEntryConfig[];
  pre_tool?: HookEntryConfig[];
  post_tool?: HookEntryConfig[];
  /** Legacy aliases. */
  before_turn?: HookEntryConfig[];
  after_turn?: HookEntryConfig[];
  before_tool_call?: HookEntryConfig[];
  after_tool_call?: HookEntryConfig[];
  /** Config-level failure policy. */
  failurePolicy?: HookFailurePolicy;
}

export interface HookDefinition {
  event: HookLifecycleEvent;
  /** Config key the entry came from; also sent as `payload.event`. */
  sourceEvent: string;
  command: string;
  timeoutMs: number;
  matcher?: string;
  onFailure?: HookFailurePolicy;
}

export interface HookRunResult {
  event: HookLifecycleEvent;
  sourceEvent: string;
  command: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

export interface HookEventOutcome {
  event: HookLifecycleEvent;
  blocked: boolean;
  reason?: string;
  results: HookRunResult[];
}

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 300_000;
const MAX_HOOK_OUTPUT_BYTES = 64 * 1024;
const STRICT_PROFILES: ReadonlySet<string> = new Set([
  "safe-dev",
  "team",
  "enterprise",
  "robotics",
]);

const EVENT_SOURCES: Record<HookLifecycleEvent, Array<keyof HooksConfig>> = {
  session_start: ["session_start"],
  session_end: ["session_end"],
  turn_end: ["turn_end", "after_turn"],
  pre_tool: ["pre_tool", "before_tool_call"],
  post_tool: ["post_tool", "after_tool_call"],
  turn_start: ["before_turn"],
};

function normalizeTimeout(entry: HookEntryConfig): number {
  const raw = entry.timeoutMs ?? entry.timeout ?? DEFAULT_HOOK_TIMEOUT_MS;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(Math.floor(raw), MAX_HOOK_TIMEOUT_MS);
}

/** Flatten a hooks config into ordered, validated hook definitions. */
export function normalizeHookDefinitions(
  hooks: HooksConfig | undefined,
): HookDefinition[] {
  if (!hooks) return [];
  const defs: HookDefinition[] = [];
  for (const [event, keys] of Object.entries(EVENT_SOURCES) as Array<
    [HookLifecycleEvent, Array<keyof HooksConfig>]
  >) {
    for (const key of keys) {
      const list = hooks[key];
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        if (!raw || typeof raw.command !== "string") continue;
        const command = raw.command.trim();
        if (!command) continue;
        const def: HookDefinition = {
          event,
          sourceEvent: String(key),
          command,
          timeoutMs: normalizeTimeout(raw),
        };
        if (typeof raw.matcher === "string" && raw.matcher.length > 0) {
          def.matcher = raw.matcher;
        }
        if (
          raw.onFailure === "fail_closed" ||
          raw.onFailure === "warn" ||
          raw.onFailure === "ignore"
        ) {
          def.onFailure = raw.onFailure;
        }
        defs.push(def);
      }
    }
  }
  return defs;
}

/** Deterministic failure policy resolution (see module header). */
export function resolveHookFailurePolicy(opts: {
  profile?: DirghaProfile;
  event: HookLifecycleEvent;
  configPolicy?: HookFailurePolicy;
  entryPolicy?: HookFailurePolicy;
}): HookFailurePolicy {
  const profile = opts.profile ?? "developer";
  if (STRICT_PROFILES.has(profile)) return "fail_closed";
  if (opts.entryPolicy) return opts.entryPolicy;
  if (opts.configPolicy) return opts.configPolicy;
  if (
    opts.event === "pre_tool" ||
    opts.event === "session_start" ||
    opts.event === "turn_start"
  ) {
    return "fail_closed";
  }
  return "warn";
}

function matches(def: HookDefinition, toolName: string | undefined): boolean {
  if (!def.matcher) return true;
  if (!toolName) return false;
  try {
    return new RegExp(def.matcher).test(toolName);
  } catch {
    return false;
  }
}

/** Execute one hook command with JSON stdin and a hard timeout. */
export function runHookCommand(
  def: HookDefinition,
  payload: unknown,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<HookRunResult> {
  const timeoutMs = opts.timeoutMs ?? def.timeoutMs;
  const started = Date.now();
  const [bin, ...args] = def.command.split(/\s+/).filter(Boolean);

  return new Promise((resolve) => {
    if (!bin) {
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        exitCode: 127,
        timedOut: false,
        durationMs: 0,
        stdout: "",
        stderr: "empty hook command",
        ok: false,
      });
      return;
    }

    let settled = false;
    let out = "";
    let err = "";
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        stdout: out,
        stderr: err,
        ok: !timedOut && exitCode === 0,
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        env: {
          ...safeEnvironment(),
          ...(opts.env ?? {}),
          DIRGHA_HOOK_EVENT: def.sourceEvent,
        },
      });
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
      resolve({
        event: def.event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        exitCode: 127,
        timedOut: false,
        durationMs: Date.now() - started,
        stdout: "",
        stderr: err,
        ok: false,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        /* already exited */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }, 250);
      killTimer.unref?.();
    }, timeoutMs);

    const append = (current: string, chunk: Buffer | string): string => {
      if (Buffer.byteLength(current, "utf8") >= MAX_HOOK_OUTPUT_BYTES) return current;
      const next = current + chunk.toString();
      return Buffer.byteLength(next, "utf8") > MAX_HOOK_OUTPUT_BYTES
        ? next.slice(0, MAX_HOOK_OUTPUT_BYTES)
        : next;
    };

    child.stdout?.on("data", (d: Buffer | string) => {
      out = append(out, d);
    });
    child.stderr?.on("data", (d: Buffer | string) => {
      err = append(err, d);
    });
    child.on("error", (e) => {
      err = append(err, e.message);
      finish(127);
    });
    child.on("close", (code, signal) => {
      finish(timedOut ? 124 : (code ?? (signal ? 128 : 1)));
    });
    child.stdin?.on("error", () => {
      /* EPIPE when the hook ignores stdin is expected */
    });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      /* swallow */
    }
  });
}

export interface LifecycleHookRunnerOptions {
  hooks?: HooksConfig;
  profile?: DirghaProfile;
  sessionId: string;
  cwd?: string;
  audit?: (entry: {
    kind: string;
    actor?: string;
    summary?: string;
    [key: string]: unknown;
  }) => Promise<void> | void;
  onLog?: (line: string) => void;
}

export interface LifecycleHookRunner {
  readonly definitions: readonly HookDefinition[];
  readonly failClosedViolations: readonly { event: HookLifecycleEvent; reason: string }[];
  runEvent(
    event: HookLifecycleEvent,
    payload: Record<string, unknown>,
    opts?: { toolName?: string },
  ): Promise<HookEventOutcome>;
  sessionStart(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  sessionEnd(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  turnEnd(payload: Record<string, unknown>): Promise<HookEventOutcome>;
  preTool(
    call: { id: string; name: string; input: unknown },
    extra?: Record<string, unknown>,
  ): Promise<HookEventOutcome>;
  postTool(
    call: { id: string; name: string; input: unknown },
    result: { content: string; isError?: boolean },
    extra?: Record<string, unknown>,
  ): Promise<HookEventOutcome>;
  flush(): Promise<void>;
}

class LifecycleHookRunnerImpl implements LifecycleHookRunner {
  readonly definitions: readonly HookDefinition[];
  readonly failClosedViolations: Array<{ event: HookLifecycleEvent; reason: string }> = [];
  private readonly profile?: DirghaProfile;
  private readonly sessionId: string;
  private readonly configPolicy?: HookFailurePolicy;
  private readonly auditFn?: LifecycleHookRunnerOptions["audit"];
  private readonly onLog: (line: string) => void;
  private readonly pendingAudits = new Set<Promise<void>>();

  constructor(opts: LifecycleHookRunnerOptions & { configPolicy?: HookFailurePolicy }) {
    this.definitions = normalizeHookDefinitions(opts.hooks);
    this.profile = opts.profile;
    this.sessionId = opts.sessionId;
    this.configPolicy = opts.configPolicy ?? opts.hooks?.failurePolicy;
    this.auditFn = opts.audit;
    this.onLog =
      opts.onLog ??
      ((line) => {
        process.stderr.write(`${line}\n`);
      });
  }

  private recordAudit(entry: Record<string, unknown>): void {
    if (!this.auditFn) return;
    try {
      const p = Promise.resolve(
        this.auditFn({
          kind: "hook",
          actor: this.sessionId,
          ...entry,
        }),
      ).catch(() => {
        /* audit failures must never break a run */
      });
      this.pendingAudits.add(p);
      void p.finally(() => this.pendingAudits.delete(p));
    } catch {
      /* swallow */
    }
  }

  async runEvent(
    event: HookLifecycleEvent,
    payload: Record<string, unknown>,
    opts: { toolName?: string } = {},
  ): Promise<HookEventOutcome> {
    const results: HookRunResult[] = [];
    for (const def of this.definitions) {
      if (def.event !== event) continue;
      if (!matches(def, opts.toolName)) continue;

      const result = await runHookCommand(def, {
        ...payload,
        event: def.sourceEvent,
        hookEvent: event,
      });
      results.push(result);

      const policy = resolveHookFailurePolicy({
        profile: this.profile,
        event,
        configPolicy: this.configPolicy,
        entryPolicy: def.onFailure,
      });

      if (result.ok) {
        this.recordAudit({
          summary: `${event} ${def.sourceEvent} ok (${result.durationMs}ms)`,
          event,
          sourceEvent: def.sourceEvent,
          command: def.command,
          exitCode: 0,
          timedOut: false,
          policy,
          outcome: "ok",
          durationMs: result.durationMs,
        });
        continue;
      }

      const detail =
        result.stderr.trim() ||
        result.stdout.trim() ||
        (result.timedOut
          ? `timed out after ${def.timeoutMs}ms`
          : `exit=${result.exitCode}`);
      const reason = `hook ${def.sourceEvent} failed (${result.timedOut ? "timeout" : `exit ${result.exitCode}`}): ${detail}`;
      const outcome =
        policy === "fail_closed"
          ? "blocked"
          : policy === "warn"
            ? "warned"
            : "ignored";

      this.recordAudit({
        summary: `${event} ${def.sourceEvent} ${outcome} (${result.timedOut ? "timeout" : `exit=${result.exitCode}`})`,
        event,
        sourceEvent: def.sourceEvent,
        command: def.command,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        policy,
        outcome,
        durationMs: result.durationMs,
        detail: detail.slice(0, 1000),
      });

      if (policy === "fail_closed") {
        this.failClosedViolations.push({ event, reason });
        this.onLog(`[dirgha] ${reason} (policy=fail_closed)`);
        return { event, blocked: true, reason, results };
      }
      if (policy === "warn") {
        this.onLog(`[dirgha] ${reason} (policy=warn)`);
      }
    }
    return { event, blocked: false, results };
  }

  sessionStart(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("session_start", payload);
  }

  sessionEnd(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("session_end", payload);
  }

  turnEnd(payload: Record<string, unknown>): Promise<HookEventOutcome> {
    return this.runEvent("turn_end", payload);
  }

  preTool(
    call: { id: string; name: string; input: unknown },
    extra: Record<string, unknown> = {},
  ): Promise<HookEventOutcome> {
    return this.runEvent(
      "pre_tool",
      { sessionId: this.sessionId, call, ...extra },
      { toolName: call.name },
    );
  }

  postTool(
    call: { id: string; name: string; input: unknown },
    result: { content: string; isError?: boolean },
    extra: Record<string, unknown> = {},
  ): Promise<HookEventOutcome> {
    return this.runEvent(
      "post_tool",
      {
        sessionId: this.sessionId,
        call,
        result: { content: result.content, isError: result.isError === true },
        ...extra,
      },
      { toolName: call.name },
    );
  }

  async flush(): Promise<void> {
    while (this.pendingAudits.size > 0) {
      await Promise.allSettled([...this.pendingAudits]);
    }
  }
}

export function createLifecycleHookRunner(
  opts: LifecycleHookRunnerOptions & { configPolicy?: HookFailurePolicy },
): LifecycleHookRunner {
  return new LifecycleHookRunnerImpl(opts);
}

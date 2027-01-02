/**
 * Headless run engine for `dirgha run`.
 *
 * Contract:
 *   --output-format stream-json  one schema-validated JSONL event per line
 *   --output-format json         one schema-validated result document
 *   --output-format text         plain assistant text on stdout
 *
 * Stable exit codes (see docs/CLI-HOOKS-HEADLESS.md):
 *   0   success
 *   2   usage / invalid arguments
 *   3   agent, provider, or internal run failure
 *   4   a fail-closed lifecycle hook failed (action blocked / run aborted)
 *   75  max turns reached (EX_TEMPFAIL)
 *
 * Lifecycle hooks (`session_start`, `session_end`, `turn_end`, `pre_tool`,
 * `post_tool`) run through the same runner as the interactive CLI, so
 * fail-closed policy and audit logging are identical.
 */

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { drainBackgroundShellNotifications } from "../tools/shell-bg.js";
import { drainSubagentReports } from "../subagents/reports.js";
import type { AgentResult, Message, Provider, StopReason, UsageTotal } from "../kernel/types.js";
import { createEventStream } from "../kernel/event-stream.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import {
  builtInTools,
  createToolExecutor,
  createToolRegistry,
} from "../tools/index.js";
import {
  createHeadlessPermissionEngine,
  HEADLESS_SHELL_SANDBOX,
  headlessAllowedTools,
} from "../safety/headless-policy.js";
import { createDefaultGuardDecisionLog } from "../safety/guard/default-log.js";
import type { GuardDecisionLog } from "../safety/guard/decision-log.js";
import { composeHooks, enforceMode } from "../context/mode-enforcement.js";
import { isAutoApprove, type Mode } from "../context/mode.js";
import { ProviderRegistry } from "../providers/index.js";
import type { DirghaConfig } from "./config.js";
import type { LoopGuardConfig } from "../subagents/loop-guard.js";
import { loadHeadlessMcpTools } from "./headless-mcp.js";
import { formatMcpInstructionsSection } from "../context/primer.js";
import { mergeLoopGuardConfig } from "./headless-options.js";
import { effectiveAgentTools, type AgentProfile } from "../agents/definitions.js";
import { appendAudit } from "../audit/writer.js";
import { createSessionStore } from "../context/session.js";
import { appendStepCost } from "../intelligence/cost-ledger.js";
import { createErrorClassifier } from "../intelligence/error-classifier.js";
import {
  buildAgentHooksFromConfig,
  createHooksRunnerFromConfig,
} from "../hooks/config-bridge.js";
import type { LifecycleHookRunnerOptions } from "../hooks/lifecycle.js";
import {
  encodeRunStreamEvent,
  RUN_STREAM_VERSION,
  validateRunResultDocument,
  validateRunStreamEvent,
  type RunOutputFormat,
  type RunResultDocument,
  type RunStatus,
  type RunStopReason,
  type RunStreamEvent,
  type RunStreamEventMap,
  type RunStreamEventType,
} from "./run-stream.js";
import { createRunStopController, type RunStopController } from "./run-stop.js";
import { checkStructuredOutput } from "./json-schema.js";

export const RUN_EXIT_OK = 0;
export const RUN_EXIT_USAGE = 2;
export const RUN_EXIT_FAILURE = 3;
export const RUN_EXIT_HOOK_BLOCKED = 4;
export const RUN_EXIT_MAX_TURNS = 75;

const ZERO_USAGE: UsageTotal = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  costUsd: 0,
};

export interface HeadlessRunOptions {
  prompt: string;
  cwd: string;
  config: DirghaConfig;
  model: string;
  provider?: Provider;
  providerFactory?: (model: string) => Provider;
  mode?: Mode;
  system?: string;
  maxTurns?: number;
  outputFormat?: RunOutputFormat;
  sessionId?: string;
  /** Earlier session messages replayed before the new prompt (`--continue`). */
  history?: Message[];
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  audit?: LifecycleHookRunnerOptions["audit"];
  now?: () => string;
  /** Loop-guard overrides; merged over `config.loopGuard`. */
  loopGuard?: Partial<LoopGuardConfig>;
  /** Provider request timeout in ms; overrides `config.providerTimeoutMs`. */
  providerTimeoutMs?: number;
  /** Wall-clock budget for the agent run. Lifecycle hooks are awaited; this
   * budget cancels the active provider/tool calls but is not a hook kill timer. */
  maxWallClockMs?: number;
  /** Stop an in-flight provider or tool call and cleanly finish the run. */
  signal?: AbortSignal;
  /** Load configured MCP servers (default true). `false` disables them. */
  mcp?: boolean;
  /** Name recorded on the session (`--title`). */
  title?: string;
  /** Reasoning effort for thinking models (`--reasoning`). */
  thinking?: "off" | "low" | "medium" | "high";
  /** Emit the model's thinking blocks (`--thinking`). */
  showThinking?: boolean;
  /** Require the final assistant text to be JSON matching this schema. */
  jsonSchema?: Record<string, unknown>;
  /** Named agent profile (`--agent`): tool policy and system prompt. */
  agent?: AgentProfile;
}

class RunStreamEmitter {
  seq = 0;
  private readonly now: () => string;
  constructor(
    private readonly format: RunOutputFormat,
    private readonly out: (chunk: string) => void,
    private readonly err: (chunk: string) => void,
    now?: () => string,
  ) {
    this.now = now ?? (() => new Date().toISOString());
  }

  emit<K extends RunStreamEventType>(
    type: K,
    data: RunStreamEventMap[K],
  ): RunStreamEvent {
    const event = {
      v: RUN_STREAM_VERSION,
      seq: this.seq++,
      ts: this.now(),
      type,
      data,
    } as RunStreamEvent;
    const checked = validateRunStreamEvent(event);
    if (!checked.ok) {
      throw new Error(
        `run stream schema violation for ${type}: ${checked.errors.join("; ")}`,
      );
    }
    if (this.format === "stream-json") {
      this.out(encodeRunStreamEvent(checked.value));
    } else if (this.format === "text") {
      if (checked.value.type === "text_delta") {
        this.out(checked.value.data.delta);
      } else if (checked.value.type === "thinking_delta") {
        this.err(checked.value.data.delta);
      } else if (checked.value.type === "error") {
        this.err(`error: ${checked.value.data.message}\n`);
      }
    }
    return checked.value;
  }
}

function extractAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    if (typeof msg.content === "string") return msg.content;
    return msg.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
  }
  return "";
}

function statusExitCode(status: RunStatus): number {
  const codes: Record<RunStatus, number> = {
    ok: RUN_EXIT_OK,
    error: RUN_EXIT_FAILURE,
    max_turns: RUN_EXIT_MAX_TURNS,
    interrupted: RUN_EXIT_FAILURE,
    hook_blocked: RUN_EXIT_HOOK_BLOCKED,
  };
  return codes[status];
}

function writeJsonResult(
  doc: RunResultDocument,
  out: (chunk: string) => void,
): void {
  const checked = validateRunResultDocument(doc);
  if (!checked.ok) {
    throw new Error(`run result schema violation: ${checked.errors.join("; ")}`);
  }
  out(`${JSON.stringify(checked.value)}\n`);
}

/**
 * `--output-format json` promises one schema-validated result document on
 * stdout, including when the run never starts (provider setup, blocked
 * session_start hook, unavailable guard log). stream-json and text keep their
 * existing early-failure output; only json needs the document written here.
 */
function writeEarlyJsonFailure(opts: {
  format: RunOutputFormat;
  out: (chunk: string) => void;
  sessionId: string;
  model: string;
  status: RunStatus;
  stopReason: RunStopReason;
  code: string;
  message: string;
}): void {
  if (opts.format !== "json") return;
  writeJsonResult(
    {
      v: RUN_STREAM_VERSION,
      ok: false,
      sessionId: opts.sessionId,
      model: opts.model,
      status: opts.status,
      stopReason: opts.stopReason,
      turns: 0,
      usage: ZERO_USAGE,
      text: "",
      error: { code: opts.code, message: opts.message },
    },
    opts.out,
  );
}

/**
 * Emit a machine-readable failure for a run that never started (config or
 * provider setup failure). Returns the stable exit code to use.
 */
export function writeRunFailure(opts: {
  format: RunOutputFormat;
  sessionId?: string;
  model: string;
  code: string;
  message: string;
  status?: RunStatus;
  stopReason?: RunStopReason;
  exitCode?: number;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  now?: () => string;
}): number {
  const out = opts.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const err = opts.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const sessionId = opts.sessionId ?? randomUUID();
  const now = opts.now ?? (() => new Date().toISOString());
  if (opts.format === "stream-json") {
    const status = opts.status ?? "error";
    const stopReason = opts.stopReason ?? "error";
    const exitCode = opts.exitCode ?? RUN_EXIT_FAILURE;
    const errorEvent = validateRunStreamEvent({
      v: RUN_STREAM_VERSION,
      seq: 0,
      ts: now(),
      type: "error",
      data: { message: opts.message, reason: opts.stopReason ?? "setup" },
    });
    const endEvent = validateRunStreamEvent({
      v: RUN_STREAM_VERSION,
      seq: 1,
      ts: now(),
      type: "run_end",
      data: {
        sessionId,
        model: opts.model,
        status,
        stopReason,
        turns: 0,
        usage: ZERO_USAGE,
        exitCode,
      },
    });
    if (!errorEvent.ok) throw new Error(errorEvent.errors.join("; "));
    if (!endEvent.ok) throw new Error(endEvent.errors.join("; "));
    out(encodeRunStreamEvent(errorEvent.value));
    out(encodeRunStreamEvent(endEvent.value));
  } else if (opts.format === "json") {
    writeJsonResult(
      {
        v: RUN_STREAM_VERSION,
        ok: false,
        sessionId,
        model: opts.model,
        status: opts.status ?? "error",
        stopReason: opts.stopReason ?? "error",
        turns: 0,
        usage: ZERO_USAGE,
        text: "",
        error: { code: opts.code, message: opts.message },
      },
      out,
    );
  } else {
    err(`error: ${opts.message}\n`);
  }
  return opts.exitCode ?? RUN_EXIT_FAILURE;
}

export async function runHeadless(
  opts: HeadlessRunOptions,
): Promise<number> {
  const out = opts.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const err = opts.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const format = opts.outputFormat ?? "text";
  // Terminal output is a completion receipt, not permission to abandon a live
  // subprocess. Progress records still stream; only the result/terminal event
  // is held until MCP, session and lifecycle cleanup have settled.
  const terminalOutput: string[] = [];
  const write = (chunk: string): void => {
    let terminal = format === "json";
    if (format === "stream-json") {
      try {
        terminal = (JSON.parse(chunk.trim()) as { type?: string }).type === "run_end";
      } catch {
        terminal = false;
      }
    }
    if (terminal) terminalOutput.push(chunk);
    else out(chunk);
  };
  const now = opts.now ?? (() => new Date().toISOString());
  const emitter = new RunStreamEmitter(format, write, err, now);
  const sessionId = opts.sessionId ?? randomUUID();
  const model = opts.model;
  const cwd = opts.cwd;
  const mode: Mode = opts.mode ?? "act";
  const maxTurns = opts.maxTurns ?? opts.config.maxTurns ?? 16;
  const providerTimeoutMs = opts.providerTimeoutMs ?? opts.config.providerTimeoutMs;
  const loopGuard = mergeLoopGuardConfig(opts.config.loopGuard, opts.loopGuard ?? {});
  const mcpEnabled = opts.mcp !== false;
  const stop = createRunStopController(opts);
  const cleanup = {
    flush: async (): Promise<void> => {},
    shutdown: async (): Promise<void> => {},
    closeSession: async (): Promise<void> => {},
    drainWrites: async (): Promise<void> => {},
  };
  try {
    stop.check();
    return await runHeadlessWithStop(opts, stop, {
      out, write, err, format, sessionId, model, cwd, mode, maxTurns, now, emitter,
      providerTimeoutMs, loopGuard, mcpEnabled, cleanup,
    });
  } catch (error) {
    const reason = stop.reason();
    if (!reason) throw error;
    const message = `Run stopped: ${reason === "timeout" ? "wall-clock deadline reached" : "interrupted"}.`;
    if (format === "json") {
      writeEarlyJsonFailure({
        format,
        out: write,
        sessionId, model, status: "interrupted",
        stopReason: reason, code: "RUN_STOPPED", message,
      });
      return RUN_EXIT_FAILURE;
    }
    if (format === "stream-json" && emitter.seq > 0) {
      // run_start already consumed sequence zero. Keep setup-time stops in the
      // same stream rather than restarting numbering with writeRunFailure.
      emitter.emit("error", { message, reason });
      emitter.emit("run_end", {
        sessionId,
        model,
        status: "interrupted",
        stopReason: reason,
        turns: 0,
        usage: ZERO_USAGE,
        exitCode: RUN_EXIT_FAILURE,
      });
      return RUN_EXIT_FAILURE;
    }
    return writeRunFailure({
      format, stdout: write, stderr: err, sessionId, model,
      code: "RUN_STOPPED", message, status: "interrupted", stopReason: reason,
      exitCode: RUN_EXIT_FAILURE, now,
    });
  } finally {
    try {
      // A deadline must never abandon a live MCP/tool subprocess. Closing can
      // fail, but it finishes before the caller observes the result.
      await cleanup.shutdown().catch(() => {});
      await cleanup.drainWrites().catch(() => {});
      await cleanup.closeSession().catch(() => {});
      await cleanup.flush().catch(() => {});
      await cleanup.drainWrites().catch(() => {});
      for (const chunk of terminalOutput) out(chunk);
    } finally {
      stop.close();
    }
  }
}

async function runHeadlessWithStop(
  opts: HeadlessRunOptions,
  stop: RunStopController,
  state: {
    out: (chunk: string) => void;
    write: (chunk: string) => void;
    err: (chunk: string) => void;
    format: RunOutputFormat;
    sessionId: string;
    model: string;
    cwd: string;
    mode: Mode;
    maxTurns: number;
    now: () => string;
    emitter: RunStreamEmitter;
    providerTimeoutMs: number | undefined;
    loopGuard: ReturnType<typeof mergeLoopGuardConfig>;
    mcpEnabled: boolean;
    cleanup: {
      flush: () => Promise<void>;
      shutdown: () => Promise<void>;
      closeSession: () => Promise<void>;
      drainWrites: () => Promise<void>;
    };
  },
): Promise<number> {
  const { out: write, err, sessionId, model, now, emitter, format, cwd, mode, maxTurns, providerTimeoutMs, loopGuard, mcpEnabled, cleanup } = state;
  stop.check();

  emitter.emit("run_start", {
    sessionId,
    model,
    cwd,
    mode,
    maxTurns,
  });

  const audit = opts.audit ?? appendAudit;
  const runner = createHooksRunnerFromConfig(opts.config, {
    sessionId,
    cwd,
    audit,
    onLog: (line) => err(`${line}\n`),
  });
  const flushLifecycle = (): Promise<void> => runner.flush();
  let flushed = false;
  cleanup.flush = async () => {
    if (flushed) return;
    flushed = true;
    await flushLifecycle();
  };
  // Persist headless usage the same way the interactive and one-shot paths do:
  // a session `usage` entry (`dirgha stats`), a step-cost ledger row
  // (`dirgha cost steps`) and a `turn-end` audit entry (`dirgha cost`).
  const session = await createSessionStore().create(sessionId).catch(() => undefined);
  const sessionTitle = opts.title?.trim();
  if (sessionTitle && session) {
    await session
      .append({ type: "title", ts: new Date().toISOString(), title: sessionTitle })
      .catch(() => undefined);
  }
  let sessionClosed = false;
  cleanup.closeSession = async () => {
    if (sessionClosed) return;
    sessionClosed = true;
    await cleanup.drainWrites();
    await session?.close();
  };
  const pendingWrites = new Set<Promise<void>>();
  cleanup.drainWrites = async () => {
    // Each lifecycle/append callback can enqueue another write while draining.
    // Cover chained writes, but retain the legacy 2s best-effort bound for the
    // entire drain. This timer never applies to MCP or tool subprocesses.
    const draining = (async () => {
      while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
      }
    })();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        draining,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      // A timed-out ancillary write stops participating in later cleanup
      // passes. Otherwise inner and outer finalizers would multiply the bound.
      if (pendingWrites.size > 0) pendingWrites.clear();
    }
  };
  const track = (write: Promise<unknown>): void => {
    const settled = write.then(() => undefined, () => undefined);
    pendingWrites.add(settled);
    void settled.finally(() => pendingWrites.delete(settled));
  };

  let provider = opts.provider;
  if (!provider) {
    try {
      provider = (
        opts.providerFactory ??
        ((m: string) =>
          new ProviderRegistry(
            providerTimeoutMs !== undefined ? { timeoutMs: providerTimeoutMs } : {},
          ).forModel(m))
      )(model);
    } catch (e) {
      const { enrichProviderKeyError } = await import("./provider-defaults.js");
      const raw = e instanceof Error ? e.message : String(e);
      const message = enrichProviderKeyError(raw);
      emitter.emit("error", { message, reason: "provider" });
      emitter.emit("run_end", {
        sessionId,
        model,
        status: "error",
        stopReason: "error",
        turns: 0,
        usage: ZERO_USAGE,
        exitCode: RUN_EXIT_FAILURE,
      });
      writeEarlyJsonFailure({
        format,
        out: write,
        sessionId,
        model,
        status: "error",
        stopReason: "error",
        code: "RUN_FAILED",
        message,
      });
      await cleanup.flush();
      return RUN_EXIT_FAILURE;
    }
  }

  const startOutcome = await runner.sessionStart({
    sessionId,
    cwd,
    model,
    mode,
    ts: now(),
  });
  stop.check();
  if (startOutcome.blocked) {
    const reason = startOutcome.reason ?? "session_start hook blocked";
    emitter.emit("error", { message: reason, reason: "hook_blocked" });
    emitter.emit("run_end", {
      sessionId,
      model,
      status: "hook_blocked",
      stopReason: "hook_blocked",
      turns: 0,
      usage: ZERO_USAGE,
      exitCode: RUN_EXIT_HOOK_BLOCKED,
    });
    writeEarlyJsonFailure({
      format,
      out: write,
      sessionId,
      model,
      status: "hook_blocked",
      stopReason: "hook_blocked",
      code: "HOOK_BLOCKED",
      message: reason,
    });
    await cleanup.flush();
    return RUN_EXIT_HOOK_BLOCKED;
  }

  const registry = createToolRegistry(builtInTools);
  const { SubagentDelegator } = await import("../subagents/delegator.js");
  const { createTaskTool } = await import("../tools/task.js");
  const taskDelegatorRef: { current: InstanceType<typeof SubagentDelegator> | null } = {
    current: null,
  };
  registry.register(
    createTaskTool({
      delegate: async (req: Parameters<InstanceType<typeof SubagentDelegator>["delegate"]>[0]) => {
        if (!taskDelegatorRef.current) {
          throw new Error("subagent delegator not yet initialised");
        }
        return taskDelegatorRef.current.delegate(req);
      },
    } as InstanceType<typeof SubagentDelegator>),
  );

  let guardLog: GuardDecisionLog;
  try {
    guardLog = createDefaultGuardDecisionLog();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    emitter.emit("error", { message, reason: "guard" });
    emitter.emit("run_end", {
      sessionId,
      model,
      status: "error",
      stopReason: "error",
      turns: 0,
      usage: ZERO_USAGE,
      exitCode: RUN_EXIT_FAILURE,
    });
    writeEarlyJsonFailure({
      format,
      out: write,
      sessionId,
      model,
      status: "error",
      stopReason: "error",
      code: "RUN_FAILED",
      message,
    });
    await cleanup.flush();
    return RUN_EXIT_FAILURE;
  }
  // Load configured MCP servers (same config sources as the interactive
  // CLI). Bridged tools join the registry and the headless allowlist; every
  // call still passes through the headless permission engine and the Guard
  // decision log.
  const mcpToolNames: string[] = [];
  let mcpInstructions: Record<string, string> = {};
  if (mcpEnabled) {
    try {
      const loading = loadHeadlessMcpTools({
        cwd,
        config: opts.config,
        onWarn: (msg) => err(`warning: ${msg}\n`),
      });
      let closing: Promise<void> | undefined;
      cleanup.shutdown = () => {
        closing ??= loading.then((mcp) => mcp.shutdown());
        return closing;
      };
      const mcp = await loading;
      mcpInstructions = mcp.instructions ?? {};
      for (const tool of mcp.tools) {
        try {
          registry.register(tool);
          mcpToolNames.push(tool.name);
        } catch (e) {
          err(
            `warning: mcp tool '${tool.name}' not registered: ${e instanceof Error ? e.message : String(e)}\n`,
          );
        }
      }
    } catch (e) {
      err(
        `warning: MCP load failed: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    }
  }
  const permission = createHeadlessPermissionEngine(cwd, {
    onAdvisory: (msg) => err(`${msg}\n`),
    guardLog,
    extraAllowedTools: mcpToolNames,
  });
  const executor = createToolExecutor({
    registry,
    cwd,
    sessionId,
    permission,
    guardLog,
  });
  const baseAllowlist = headlessAllowedTools(mcpToolNames);
  const allowlist =
    opts.agent !== undefined
      ? new Set(effectiveAgentTools(opts.agent, baseAllowlist))
      : baseAllowlist;
  const sanitized = registry.sanitize({
    descriptionLimit: 200,
    allowlist,
  });

  const messages: Message[] = [];
  const systemPrompt = [
    opts.system,
    opts.agent?.prompt,
    formatMcpInstructionsSection(mcpInstructions),
  ].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  if (systemPrompt.length > 0) messages.push({ role: "system", content: systemPrompt.join("\n\n") });
  if (opts.history?.length) messages.push(...opts.history);
  messages.push({ role: "user", content: opts.prompt });
  // Persist the user prompt before the turn so a crash mid-stream still leaves
  // a recoverable transcript prefix (the loop persists the rest once). The
  // write is tracked, not awaited: a stalled append is covered by the bounded
  // drain instead of holding the run open forever.
  if (session) {
    track(session.append({
      type: "message",
      ts: now(),
      message: { role: "user", content: opts.prompt },
    }).catch(() => {}));
  }

  taskDelegatorRef.current = new SubagentDelegator({
    registry,
    providers: new ProviderRegistry(
      providerTimeoutMs !== undefined ? { timeoutMs: providerTimeoutMs } : {},
    ),
    defaultModel: model,
    cwd,
    parentSessionId: sessionId,
    sandboxPolicy: HEADLESS_SHELL_SANDBOX,
  });

  const events = createEventStream();
  let errorEmitted = false;
  let lastErrorMessage: string | undefined;
  let providerTimeout: { code: string; message: string } | undefined;
  let lastStepModel = model;
  events.subscribe((ev) => {
    switch (ev.type) {
      case "agent_start":
        emitter.emit("agent_start", {
          sessionId: ev.sessionId,
          model: ev.model,
        });
        break;
      case "turn_start":
        emitter.emit("turn_start", {
          turnId: ev.turnId,
          turnIndex: ev.turnIndex,
        });
        break;
      case "text_delta":
        if (ev.delta.length > 0) {
          emitter.emit("text_delta", { delta: ev.delta });
        }
        break;
      case "text_end":
        emitter.emit("text_end", {});
        break;
      case "thinking_delta":
        if (opts.showThinking === true && ev.delta.length > 0) {
          emitter.emit("thinking_delta", { delta: ev.delta });
        }
        break;
      case "tool_exec_start":
        emitter.emit("tool_start", {
          id: ev.id,
          name: ev.name,
          input: ev.input ?? null,
        });
        break;
      case "tool_exec_end":
        emitter.emit("tool_end", {
          id: ev.id,
          output: ev.output,
          isError: ev.isError,
          durationMs: ev.durationMs,
        });
        break;
      case "usage":
        emitter.emit("usage", {
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cachedTokens: ev.cachedTokens ?? 0,
        });
        break;
      case "turn_end":
        emitter.emit("turn_end", {
          turnId: ev.turnId,
          stopReason: ev.stopReason,
        });
        break;
      case "step_cost": {
        lastStepModel = ev.model;
        if (session) {
          track(session.append({
            type: "usage",
            ts: now(),
            usage: {
              inputTokens: ev.inputTokens,
              outputTokens: ev.outputTokens,
              cachedTokens: ev.cachedTokens,
              costUsd: ev.costUsd ?? 0,
            },
          }));
        }
        track(appendStepCost({
          sessionId,
          threadId: sessionId,
          step: ev.turnIndex,
          role: ev.role,
          provider: ev.provider,
          model: ev.model,
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cachedTokens: ev.cachedTokens,
          costUsd: ev.costUsd,
          pricing: ev.pricing,
        }));
        break;
      }
      case "agent_end":
        track(Promise.resolve().then(() => audit({
          kind: "turn-end",
          actor: sessionId,
          summary: `model=${lastStepModel} stop=${ev.stopReason} in=${ev.usage.inputTokens} out=${ev.usage.outputTokens}`,
          model: lastStepModel,
          stopReason: ev.stopReason,
          usage: ev.usage,
        })));
        break;
      case "error":
        errorEmitted = true;
        if (ev.code === "PROVIDER_TIMEOUT" && providerTimeout === undefined) {
          providerTimeout = { code: ev.code, message: ev.message };
        }
        lastErrorMessage = ev.message;
        emitter.emit("error", {
          message: ev.message,
          ...(ev.code !== undefined ? { code: ev.code } : {}),
          ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
        });
        break;
      default:
        break;
    }
  });

  const userHooks = buildAgentHooksFromConfig(opts.config, {
    runner,
    sessionId,
    cwd,
    audit,
    onLog: (line) => err(`${line}\n`),
  });
  const hooks = composeHooks(enforceMode(mode), userHooks);

  let result: AgentResult | undefined;
  let thrown: unknown;
  try {
    result = await runAgentLoop({
      signal: stop.signal,
      sessionId,
      drainBackgroundShellNotifications: () => drainBackgroundShellNotifications(sessionId),
      drainSubagentReports: () => drainSubagentReports(sessionId),
      model,
      messages,
      tools: sanitized.definitions,
      maxTurns,
      provider,
      toolExecutor: executor,
      events,
      autoApprove: isAutoApprove(mode),
      ...(opts.thinking !== undefined ? { thinking: opts.thinking } : {}),
      errorClassifier: createErrorClassifier(),
      ...(session !== undefined ? { session } : {}),
      ...(hooks !== undefined ? { hooks } : {}),
      ...(Object.keys(loopGuard).length > 0 ? { loopGuard } : {}),
    });
  } catch (e) {
    thrown = e;
  }

  // The kernel reports whether it observed the cancellation. A timer that
  // fires after a normally completed loop must not rewrite that result.
  const interruptedReason = stop.reason() !== undefined &&
    (result?.stopReason === "aborted" || thrown !== undefined)
    ? stop.reason()
    : undefined;
  if (interruptedReason && thrown === undefined) {
    thrown = new Error(`Run stopped: ${interruptedReason === "timeout" ? "wall-clock deadline reached" : "interrupted"}`);
  }
  if (thrown !== undefined) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    if (!interruptedReason && message === "progress") {
      result = { messages, usage: ZERO_USAGE, stopReason: "error", turnCount: 0, sessionId };
    } else {
      if (!errorEmitted) {
        emitter.emit("error", {
          message,
          ...(interruptedReason ? { reason: interruptedReason } : { reason: "exception" }),
        });
        errorEmitted = true;
      }
      result = {
        messages,
        usage: ZERO_USAGE,
        stopReason: (interruptedReason ? "aborted" : "error") as StopReason,
        turnCount: 0,
        sessionId,
      };
    }
  }
  const finalResult: AgentResult = result ?? {
    messages,
    usage: ZERO_USAGE,
    stopReason: "error" as StopReason,
    turnCount: 0,
    sessionId,
  };

  const endOutcome = await runner.sessionEnd({
    sessionId,
    stopReason: finalResult.stopReason,
    turns: finalResult.turnCount,
    usage: finalResult.usage,
    ts: now(),
  });

  let status: RunStatus = "ok";
  let stopReasonOut: RunStopReason = interruptedReason ?? finalResult.stopReason;
  if (interruptedReason) status = "interrupted";
  else if (thrown !== undefined || finalResult.stopReason === "error" || finalResult.stopReason === "aborted") {
    status = "error";
  } else if (finalResult.stopReason === "max_turns") {
    status = "max_turns";
  }
  const text = interruptedReason ? "" : extractAssistantText(finalResult.messages);
  const emptyLoopStop =
    status === "ok" && finalResult.stopReason === "loop" && text.trim().length === 0;
  if (emptyLoopStop) status = "error";
  const hookViolation =
    runner.failClosedViolations[0] ??
    (endOutcome.blocked
      ? {
          event: endOutcome.event,
          reason: endOutcome.reason ?? "session_end hook blocked",
        }
      : undefined);
  if (hookViolation) {
    status = "hook_blocked";
    stopReasonOut = "hook_blocked";
    emitter.emit("error", {
      message: hookViolation.reason,
      reason: "hook_blocked",
    });
    errorEmitted = true;
  }
  if (emptyLoopStop) {
    emitter.emit("error", {
      message: "run stopped by the loop guard with no assistant text",
      reason: "empty_output",
    });
  }
  if (status === "ok" && opts.jsonSchema !== undefined) {
    const schemaCheck = checkStructuredOutput(opts.jsonSchema, text);
    if (!schemaCheck.ok) {
      status = "error";
      lastErrorMessage = schemaCheck.message;
      errorEmitted = true;
      emitter.emit("error", { message: schemaCheck.message, reason: "json_schema" });
    }
  }
  const exitCode = statusExitCode(status);

  // Preserve the stream's error-before-terminal ordering. JSON keeps error
  // detail in its single result document; text already reported the error.
  if (interruptedReason && !errorEmitted) {
    emitter.emit("error", {
      message: `Run stopped: ${interruptedReason === "timeout" ? "wall-clock deadline reached" : "interrupted"}`,
      reason: interruptedReason,
    });
  }

  // Terminal output is a receipt, not permission to abandon live work.
  // Cooperative subprocess shutdown runs without a return-first timer.
  await cleanup.shutdown().catch(() => {});
  await cleanup.drainWrites().catch(() => {});
  await cleanup.closeSession().catch(() => {});
  await cleanup.flush().catch(() => {});
  await cleanup.drainWrites().catch(() => {});

  if (format === "json") {
    const timeoutFailure = status === "error" ? providerTimeout : undefined;
    const errorMessage = timeoutFailure?.message ?? (emptyLoopStop
      ? "run stopped by the loop guard with no assistant text"
      : errorEmitted
        ? status === "hook_blocked"
          ? hookViolation?.reason ?? "fail-closed hook blocked the run"
          : thrown instanceof Error
            ? thrown.message
            : lastErrorMessage ??
              (finalResult.stopReason === "error"
                ? "agent run ended with an error"
                : undefined)
        : undefined);
    const doc: RunResultDocument = {
      v: RUN_STREAM_VERSION,
      ok: exitCode === RUN_EXIT_OK,
      sessionId,
      model,
      status,
      stopReason: stopReasonOut,
      turns: finalResult.turnCount,
      usage: finalResult.usage,
      text,
      ...(exitCode !== RUN_EXIT_OK
        ? {
            error: {
              code:
                timeoutFailure !== undefined
                  ? timeoutFailure.code
                  : status === "interrupted"
                    ? "RUN_STOPPED"
                    : status === "hook_blocked"
                      ? "HOOK_BLOCKED"
                      : status === "max_turns"
                        ? "MAX_TURNS"
                        : emptyLoopStop
                          ? "EMPTY_OUTPUT"
                          : "RUN_FAILED",
              message:
                errorMessage ??
                (status === "max_turns"
                  ? `max turns reached (${maxTurns})`
                  : "run failed"),
            },
          }
        : {}),
    };
    writeJsonResult(doc, write);
  } else if (format === "stream-json") {
    emitter.emit("run_end", {
      sessionId,
      model,
      status,
      stopReason: stopReasonOut,
      turns: finalResult.turnCount,
      usage: finalResult.usage,
      exitCode,
      ...(text.length > 0 ? { text } : {}),
    });
  } else {
    if (text.length > 0 && !text.endsWith("\n")) write("\n");
  }

  return exitCode;
}

/**
 * `--interactive` split-footer mode: output streams above a footer that
 * accepts the next user message, and each submitted line continues the same
 * session. `/exit`, `exit`, `quit` or Ctrl-D end the session.
 */
export const INTERACTIVE_PROMPT = "dirgha> ";
export const INTERACTIVE_EXIT_WORDS = ["exit", "quit", "/exit", "/quit"] as const;

export interface InteractiveFooter {
  /** Resolve with the next submitted line, or null on EOF (Ctrl-D). */
  ask(): Promise<string | null>;
  close(): void;
}

/** Readline footer used by `dirgha run --interactive`. */
export function createReadlineFooter(
  options: {
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    /** Defaults to input.isTTY; tests can force either mode. */
    terminal?: boolean;
  } = {},
): InteractiveFooter {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const terminal =
    options.terminal ?? (input as { isTTY?: boolean }).isTTY === true;
  const rl = createInterface({
    input,
    output,
    terminal,
    prompt: INTERACTIVE_PROMPT,
  });
  // Lines typed while a run is streaming are buffered so a message written
  // ahead of the next prompt is not dropped.
  const pending: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let closed = false;
  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else pending.push(line);
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()!(null);
  });
  return {
    ask: () =>
      new Promise<string | null>((resolve) => {
        const queued = pending.shift();
        if (queued !== undefined) {
          resolve(queued);
          return;
        }
        if (closed) {
          resolve(null);
          return;
        }
        if (terminal) rl.prompt();
        waiters.push(resolve);
      }),
    close: () => rl.close(),
  };
}

/** Footer rule drawn above the prompt line. */
export function interactiveFooterRule(width = 72): string {
  const label = " dirgha run · interactive · type a message, exit to quit ";
  const rest = Math.max(0, width - label.length - 2);
  return `──${label}${"─".repeat(rest)}`;
}

export interface InteractiveLoopOptions {
  /** First message, run before the footer asks for input. */
  initialPrompt?: string;
  /** Run one message to completion; returns the run's exit code. */
  runPrompt: (prompt: string) => Promise<number>;
  footer: InteractiveFooter;
  stdout?: (chunk: string) => void;
}

export async function runInteractiveLoop(
  options: InteractiveLoopOptions,
): Promise<number> {
  const write =
    options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  let code = 0;
  const initial = options.initialPrompt?.trim();
  if (initial) {
    write("\n");
    code = await options.runPrompt(initial);
  }
  for (;;) {
    write(`\n${interactiveFooterRule()}\n`);
    const line = await options.footer.ask();
    if (line === null) break;
    const text = line.trim();
    if (text === "") continue;
    if ((INTERACTIVE_EXIT_WORDS as readonly string[]).includes(text.toLowerCase())) {
      break;
    }
    code = await options.runPrompt(text);
  }
  options.footer.close();
  return code;
}

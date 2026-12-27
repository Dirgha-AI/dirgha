// Licensed under the Apache License, Version 2.0.

/**
 * Agent-loop eval executor.
 *
 * Adapts {@link runAgentLoop} to the eval runner's `TaskExecutor` contract:
 * it builds the tool registry and executor for a working directory, records
 * the kernel event stream into a `TrajectoryRecord`, and returns an
 * `EvalResult` carrying the token usage of the run.
 *
 * The executor is model-facing only through the injected `ProviderRegistry`,
 * so eval tests can substitute a scripted provider and stay offline.
 */

import { runAgentLoop } from '../../kernel/agent-loop.js';
import { createEventStream } from '../../kernel/event-stream.js';
import type { AgentEvent, Message, StopReason, ToolExecutor } from '../../kernel/types.js';
import { createSystemRuntime, type RunRuntime } from '../../kernel/runtime.js';
import { ProviderRegistry } from '../../providers/index.js';
import { builtInTools, createToolExecutor, createToolRegistry } from '../../tools/index.js';
import type { TaskContext, TaskExecution, TaskExecutor } from '../runner.js';
import {
  addUsage,
  appendStep,
  createTrajectory,
  finalizeTrajectory,
  type TrajectoryRecord,
} from '../trajectory.js';
import type { EvalTask } from '../types.js';

export interface AgentLoopExecutorOptions {
  model: string;
  /** Working directory for the agent's tools. Defaults to `process.cwd()`. */
  cwd?: string;
  providers?: ProviderRegistry;
  maxTurns?: number;
  /** Default system prompt; a task's own `system` takes precedence. */
  system?: string;
  /**
   * Cancels the loop between turns and during a stream or tool call. The
   * eval CLI's per-task timeout aborts through this signal so a timed-out
   * task stops doing work instead of running on in a discarded sandbox.
   */
  signal?: AbortSignal;
  /** Injectable clock/RNG; defaults to the wall clock. */
  runtime?: RunRuntime;
  /** Optional tool executor override (used by deterministic fixture replay). */
  toolExecutor?: ToolExecutor;
}

const DEFAULT_MAX_TURNS = 12;
const TRAJECTORY_SUITE = 'agent-loop';

interface EventRecorder {
  readonly trajectory: TrajectoryRecord;
  readonly inputTokens: number;
  readonly outputTokens: number;
  record(event: AgentEvent): void;
  flush(): void;
}

function createEventRecorder(trajectory: TrajectoryRecord, runtime: RunRuntime): EventRecorder {
  const toolNames = new Map<string, string>();
  let pendingText = '';
  let inputTokens = 0;
  let outputTokens = 0;

  const flushText = (): void => {
    if (pendingText.length === 0) return;
    appendStep(trajectory, { type: 'message', role: 'assistant', content: pendingText, at: runtime.iso() });
    pendingText = '';
  };

  return {
    trajectory,
    get inputTokens(): number {
      return inputTokens;
    },
    get outputTokens(): number {
      return outputTokens;
    },
    flush: flushText,
    record(event: AgentEvent): void {
      switch (event.type) {
        case 'text_delta':
          pendingText += event.delta;
          break;
        case 'text_end':
        case 'toolcall_start':
        case 'turn_end':
          flushText();
          break;
        case 'tool_exec_start':
          toolNames.set(event.id, event.name);
          appendStep(trajectory, {
            type: 'tool_call',
            toolName: event.name,
            toolInput: event.input,
            at: runtime.iso(),
          });
          break;
        case 'tool_exec_end': {
          const toolName = toolNames.get(event.id);
          appendStep(trajectory, {
            type: 'tool_result',
            ...(toolName !== undefined ? { toolName } : {}),
            toolOutput: event.output,
            ok: !event.isError,
            at: runtime.iso(),
          });
          break;
        }
        case 'usage': {
          inputTokens += event.inputTokens;
          outputTokens += event.outputTokens;
          const usage = {
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            costUsd: 0,
          };
          addUsage(trajectory, usage);
          appendStep(trajectory, { type: 'usage', usage, at: runtime.iso() });
          break;
        }
        case 'error':
          appendStep(trajectory, { type: 'error', content: event.message, at: runtime.iso() });
          break;
        default:
          break;
      }
    },
  };
}

export function createAgentLoopExecutor(opts: AgentLoopExecutorOptions): TaskExecutor {
  const providers = opts.providers ?? new ProviderRegistry();
  const runtime = opts.runtime ?? createSystemRuntime();
  return async (task: EvalTask, context?: TaskContext): Promise<TaskExecution> => {
    const started = runtime.now();
    const cwd = context?.cwd ?? opts.cwd ?? process.cwd();
    const sessionId = runtime.id();
    const events = createEventStream();
    const registry = createToolRegistry(builtInTools);
    const toolExecutor = opts.toolExecutor ?? createToolExecutor({ registry, cwd, sessionId });
    const tools = registry.sanitize({ descriptionLimit: 200 }).definitions;
    const provider = providers.forModel(opts.model);
    const system = task.system ?? opts.system;

    const trajectory = createTrajectory({
      runId: sessionId,
      taskId: task.id,
      suite: TRAJECTORY_SUITE,
      model: opts.model,
      provider: provider.id,
      startedAt: runtime.iso(),
    });
    if (system !== undefined) {
      appendStep(trajectory, { type: 'message', role: 'system', content: system, at: runtime.iso() });
    }
    appendStep(trajectory, { type: 'message', role: 'user', content: task.prompt, at: runtime.iso() });

    const recorder = createEventRecorder(trajectory, runtime);
    const unsubscribe = events.subscribe((event) => recorder.record(event));
    let stopReason: StopReason | undefined;
    let failure: string | undefined;

    try {
      const messages: Message[] = [];
      if (system !== undefined) messages.push({ role: 'system', content: system });
      messages.push({ role: 'user', content: task.prompt });

      const result = await runAgentLoop({
        sessionId,
        model: opts.model,
        messages,
        tools,
        maxTurns: task.maxTurns ?? opts.maxTurns ?? DEFAULT_MAX_TURNS,
        provider,
        toolExecutor,
        events,
        runtime,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      stopReason = result.stopReason;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      unsubscribe();
      recorder.flush();
      events.close();
    }

    const ok = failure === undefined && stopReason !== 'error';
    const reason =
      failure !== undefined
        ? `agent loop failed: ${failure}`
        : `agent loop stopped: ${stopReason ?? 'unknown'}`;
    finalizeTrajectory(trajectory, { ok, reason, endedAt: runtime.iso() });

    return {
      result: {
        taskId: task.id,
        ok,
        reason,
        durationMs: runtime.now() - started,
        usage: {
          inputTokens: recorder.inputTokens,
          outputTokens: recorder.outputTokens,
          costUsd: 0,
        },
      },
      trajectory,
    };
  };
}

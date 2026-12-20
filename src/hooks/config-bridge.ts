/**
 * Bridges user-defined lifecycle hooks from config into the `AgentHooks`
 * shape expected by `runAgentLoop`.
 *
 * Mapping (canonical events + legacy aliases):
 *   session_start                    → LifecycleHookRunner.sessionStart (callers)
 *   session_end                      → LifecycleHookRunner.sessionEnd   (callers)
 *   turn_end / after_turn            → AgentHooks.afterTurn
 *   pre_tool / before_tool_call      → AgentHooks.beforeToolCall (blocks on fail-closed failure)
 *   post_tool / after_tool_call      → AgentHooks.afterToolCall
 *   before_turn                      → AgentHooks.beforeTurn (legacy)
 *
 * Hook execution, bounded timeouts, failure policy, and audit logging live
 * in `lifecycle.ts`. This module only adapts their outcomes to the kernel.
 */

import type { AgentHooks, ToolCall, ToolResult } from "../kernel/types.js";
import type { DirghaConfig } from "../cli/config.js";
import { safeEnvironment } from "../utils/env.js";
import { isCleanMode } from "../cli/clean-mode.js";
import type { DirghaProfile } from "../safety/modules-config.js";
import { appendAudit } from "../audit/writer.js";
import {
  createLifecycleHookRunner,
  normalizeHookDefinitions,
  type HookLifecycleEvent,
  type LifecycleHookRunner,
  type LifecycleHookRunnerOptions,
} from "./lifecycle.js";

export interface BuildAgentHooksOptions {
  runner?: LifecycleHookRunner;
  profile?: DirghaProfile;
  sessionId?: string;
  cwd?: string;
  audit?: LifecycleHookRunnerOptions["audit"];
  onLog?: (line: string) => void;
}

function hasEvent(runner: LifecycleHookRunner, event: HookLifecycleEvent): boolean {
  return runner.definitions.some((def) => def.event === event);
}

export function createHooksRunnerFromConfig(
  config: DirghaConfig,
  opts: BuildAgentHooksOptions = {},
): LifecycleHookRunner {
  return createLifecycleHookRunner({
    hooks: config.hooks,
    profile: opts.profile ?? config.profile,
    sessionId: opts.sessionId ?? "cli",
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    audit: opts.audit ?? appendAudit,
    ...(opts.onLog !== undefined ? { onLog: opts.onLog } : {}),
  });
}

export function buildAgentHooksFromConfig(
  config: DirghaConfig,
  opts: BuildAgentHooksOptions = {},
): AgentHooks | undefined {
  if (isCleanMode()) return undefined;
  const cfg = config.hooks;
  if (!cfg) return undefined;
  const runner = opts.runner ?? createHooksRunnerFromConfig(config, opts);
  if (normalizeHookDefinitions(cfg).length === 0) return undefined;

  const hooks: AgentHooks = {};

  if (hasEvent(runner, "turn_start")) {
    hooks.beforeTurn = async (turnIndex, messages) => {
      const outcome = await runner.runEvent("turn_start", {
        turnIndex,
        messages,
      });
      return outcome.blocked ? "abort" : "continue";
    };
  }

  if (hasEvent(runner, "turn_end")) {
    hooks.afterTurn = async (turnIndex, usage) => {
      await runner.turnEnd({ turnIndex, usage });
    };
  }

  if (hasEvent(runner, "pre_tool")) {
    hooks.beforeToolCall = async (call: ToolCall) => {
      const outcome = await runner.preTool(call);
      if (outcome.blocked) {
        return {
          block: true,
          reason: outcome.reason ?? `hook pre_tool blocked ${call.name}`,
        };
      }
      return undefined;
    };
  }

  if (hasEvent(runner, "post_tool")) {
    hooks.afterToolCall = async (call: ToolCall, result: ToolResult) => {
      let current = result;
      const outcome = await runner.postTool(call, current);
      if (outcome.blocked) {
        return {
          isError: true,
          content: `[HOOK BLOCK] ${outcome.reason ?? "post_tool hook failed"}\n${current.content}`,
          ...(current.metadata !== undefined
            ? { metadata: current.metadata }
            : {}),
          ...(current.durationMs !== undefined
            ? { durationMs: current.durationMs }
            : {}),
        };
      }
      // Legacy convention: a failing `after_tool_call` hook that wrote
      // stdout replaces the tool result content.
      for (const r of outcome.results) {
        if (
          r.sourceEvent === "after_tool_call" &&
          !r.ok &&
          r.stdout.length > 0
        ) {
          current = { ...current, content: r.stdout };
        }
      }
      return current;
    };
  }

  return hooks;
}

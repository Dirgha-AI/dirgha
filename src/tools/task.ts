/**
 * `task` tool: lets the parent agent delegate a well-scoped sub-problem
 * to a fresh agent instance. Returns only the final text output so the
 * parent's context stays clean.
 */

import type { Tool, ToolContext } from './registry.js';
import type { ToolResult } from '../kernel/types.js';
import type { SubagentDelegator } from '../subagents/delegator.js';
import { queueSubagentReport } from '../subagents/reports.js';

interface Input {
  prompt: string;
  system?: string;
  agent?: string;
  toolAllowlist?: string[];
  maxTurns?: number;
  model?: string;
  background?: boolean;
}

export function createTaskTool(delegator: SubagentDelegator): Tool {
  return {
    name: 'task',
    description: 'Delegate a sub-problem to a fresh agent with its own conversation, tool set, and budget. Optionally launch a named agent (built-in explore or general, or a custom agent from .dirgha/agents) which brings its own tools, model and permissions. Returns only the sub-agent\'s final text answer.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The sub-agent\'s goal.' },
        system: { type: 'string', description: 'System prompt for the sub-agent (optional).' },
        agent: { type: 'string', description: 'Named agent to launch: a built-in (explore, general) or a custom agent from .dirgha/agents. Omit for the default subagent tool set.' },
        toolAllowlist: { type: 'array', items: { type: 'string' }, description: 'Optional subset of tool names the sub-agent may use.' },
        maxTurns: { type: 'integer', minimum: 1, maximum: 24 },
        model: { type: 'string' },
        background: {
          type: 'boolean',
          description: 'Return immediately and deliver the sub-agent\'s final answer as a report at the next turn boundary instead of waiting.',
        },
      },
      required: ['prompt'],
    },
    async execute(rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
      const input = rawInput as Input;
      if (input.background === true) {
        const { background: _background, ...request } = input;
        void delegator.delegate(request).then(
          (result) =>
            queueSubagentReport(ctx.sessionId, {
              sessionId: result.sessionId,
              ...(request.agent !== undefined ? { agent: request.agent } : {}),
              task: request.prompt,
              stopReason: result.stopReason,
              output: result.output,
            }),
          (error: unknown) =>
            queueSubagentReport(ctx.sessionId, {
              sessionId: "(launch failed)",
              ...(request.agent !== undefined ? { agent: request.agent } : {}),
              task: request.prompt,
              stopReason: "error",
              output: error instanceof Error ? error.message : String(error),
            }),
        );
        return {
          content:
            "Sub-agent started in the background. Its report arrives at the next turn boundary; keep working on what does not depend on it.",
          isError: false,
          metadata: { background: true },
        };
      }
      const result = await delegator.delegate(input);
      return {
        content: result.output || '(sub-agent produced no output)',
        isError: result.stopReason === 'error',
        metadata: {
          subSessionId: result.sessionId,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          stopReason: result.stopReason,
        },
      };
    },
  };
}

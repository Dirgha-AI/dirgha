// Licensed under the Apache License, Version 2.0.

/**
 * Offline unit tests for the agent-loop eval executor.
 *
 * A scripted fake provider stands in for a model, and a plain object stands
 * in for the provider registry: the real agent loop runs, but nothing leaves
 * the process and no network or API key is ever touched.
 */

import { describe, expect, it } from 'vitest';
import type { AgentEvent, Provider, StreamRequest } from '../../kernel/types.js';
import type { ProviderRegistry } from '../../providers/index.js';
import { createAgentLoopExecutor } from '../executors/agent-loop.js';
import { makeEvalTask } from './fixtures.js';

function scriptedProvider(turns: AgentEvent[][], seen: StreamRequest[] = []): Provider {
  let turn = 0;
  return {
    id: 'fake-provider',
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(request: StreamRequest): AsyncIterableIterator<AgentEvent> {
      seen.push(request);
      const events = turns[Math.min(turn, turns.length - 1)] ?? [];
      turn += 1;
      for (const event of events) yield event;
    },
  };
}

function registryFor(provider: Provider): ProviderRegistry {
  return { forModel: () => provider } as unknown as ProviderRegistry;
}

describe('createAgentLoopExecutor', () => {
  it('runs the loop and records messages and usage in the trajectory', async () => {
    const seen: StreamRequest[] = [];
    const provider = scriptedProvider(
      [
        [
          { type: 'text_delta', delta: 'all done' },
          { type: 'text_end' },
          { type: 'usage', inputTokens: 10, outputTokens: 4 },
        ],
      ],
      seen,
    );
    const execute = createAgentLoopExecutor({ model: 'fake-model', providers: registryFor(provider) });

    const execution = await execute(
      makeEvalTask({ id: 'task-a', prompt: 'say done', system: 'be brief' }),
    );

    expect(execution.result).toMatchObject({
      taskId: 'task-a',
      ok: true,
      reason: 'agent loop stopped: end_turn',
      usage: { inputTokens: 10, outputTokens: 4, costUsd: 0 },
    });

    const trajectory = execution.trajectory;
    expect(trajectory).toBeDefined();
    expect(trajectory).toMatchObject({
      schemaVersion: 1,
      taskId: 'task-a',
      model: 'fake-model',
      provider: 'fake-provider',
      ok: true,
    });
    expect(trajectory?.usage).toEqual({ inputTokens: 10, outputTokens: 4, costUsd: 0 });
    expect(trajectory?.steps.map((step) => step.type)).toEqual([
      'message',
      'message',
      'message',
      'usage',
    ]);
    expect(trajectory?.steps[0]).toMatchObject({ role: 'system', content: 'be brief' });
    expect(trajectory?.steps[1]).toMatchObject({ role: 'user', content: 'say done' });
    expect(trajectory?.steps[2]).toMatchObject({ role: 'assistant', content: 'all done' });
    expect(trajectory?.steps[3]?.usage).toEqual({ inputTokens: 10, outputTokens: 4, costUsd: 0 });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.messages[0]).toMatchObject({ role: 'system', content: 'be brief' });
    expect(seen[0]?.messages[1]).toMatchObject({ role: 'user', content: 'say done' });
  });

  it('uses the executor system prompt when the task has none, and the task system prompt when both exist', async () => {
    const seen: StreamRequest[] = [];
    const provider = scriptedProvider([[{ type: 'text_delta', delta: 'ok' }, { type: 'text_end' }]], seen);
    const execute = createAgentLoopExecutor({
      model: 'm',
      system: 'default system',
      providers: registryFor(provider),
    });

    await execute(makeEvalTask({ id: 'default-system' }));
    await execute(makeEvalTask({ id: 'task-system', system: 'task system' }));

    expect(seen[0]?.messages[0]).toMatchObject({ role: 'system', content: 'default system' });
    expect(seen[1]?.messages[0]).toMatchObject({ role: 'system', content: 'task system' });
  });

  it('records tool call and tool result steps from the event stream', async () => {
    const provider = scriptedProvider([
      [
        { type: 'toolcall_start', id: 'call-1', name: 'missing_tool' },
        { type: 'toolcall_end', id: 'call-1', input: { path: 'x' } },
      ],
      [
        { type: 'text_delta', delta: 'recovered' },
        { type: 'text_end' },
      ],
    ]);
    const execute = createAgentLoopExecutor({ model: 'm', providers: registryFor(provider) });

    const execution = await execute(makeEvalTask({ id: 'tool-task' }));

    expect(execution.result.ok).toBe(true);
    const steps = execution.trajectory?.steps ?? [];
    const call = steps.find((step) => step.type === 'tool_call');
    const result = steps.find((step) => step.type === 'tool_result');
    expect(call).toMatchObject({ toolName: 'missing_tool', toolInput: { path: 'x' } });
    expect(result).toMatchObject({ toolName: 'missing_tool', ok: false });
    expect(result?.toolOutput).toContain('not registered');
  });

  it('reports a provider failure as a failed result with an error step', async () => {
    const failing: Provider = {
      id: 'failing-provider',
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(): AsyncIterableIterator<AgentEvent> {
        throw new Error('boom');
      },
    };
    const execute = createAgentLoopExecutor({ model: 'm', providers: registryFor(failing) });

    const execution = await execute(makeEvalTask({ id: 'failing' }));

    expect(execution.result).toMatchObject({
      taskId: 'failing',
      ok: false,
      reason: 'agent loop stopped: error',
    });
    expect(execution.trajectory?.ok).toBe(false);
    expect(
      execution.trajectory?.steps.some((step) => step.type === 'error' && step.content === 'boom'),
    ).toBe(true);
  });
});

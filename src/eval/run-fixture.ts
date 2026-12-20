// Licensed under the Apache License, Version 2.0.

/**
 * Deterministic run-trace fixtures: record one agent-loop run (provider
 * responses, tool results and the injected clock/RNG seed) and replay it
 * offline through the same loop with a deterministic runtime.
 *
 * A fixture is pure data. Replay never opens a socket, reads a model key or
 * executes a real tool: the recorded provider stream is served in order and
 * the recorded tool results are matched by call name and input. Any
 * divergence — a changed prompt, an extra model turn, a different tool call
 * or a changed output digest — throws {@link ReplayDriftError} naming the
 * drift site, so a fixture gate fails loudly instead of silently passing.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  AgentEvent,
  Message,
  StopReason,
  ToolDefinition,
  ToolExecutor,
  ToolResult,
} from '../kernel/types.js';
import {
  createDeterministicRuntime,
  type DeterministicRuntimeOptions,
  type RunRuntime,
} from '../kernel/runtime.js';
import type { Provider, StreamRequest } from '../kernel/types.js';
import type { ProviderRegistry } from '../providers/index.js';
import { createAgentLoopExecutor } from './executors/agent-loop.js';
import { hashJson } from './fingerprint.js';
import type { EvalResult, EvalTask, EvalUsage } from './types.js';
import type { TrajectoryRecord } from './trajectory.js';

export interface RunFixtureRequest {
  model: string;
  messages: Message[];
  tools?: ToolDefinition[];
}

export interface RunFixtureTurn {
  request: RunFixtureRequest;
  events: AgentEvent[];
}

export interface RunFixtureToolResult {
  name: string;
  input: unknown;
  content: string;
  isError: boolean;
  metadata?: Record<string, unknown>;
}

export interface RunFixtureTask {
  id: string;
  prompt: string;
  system?: string;
  maxTurns?: number;
}

export interface RunFixtureExpected {
  ok: boolean;
  reason: string;
  usage: EvalUsage;
  digest: string;
}

export interface RunTraceFixture {
  schemaVersion: 1;
  id: string;
  model: string;
  provider: string;
  runtime: { startMs: number; stepMs: number; seed: number };
  task: RunFixtureTask;
  turns: RunFixtureTurn[];
  toolResults: RunFixtureToolResult[];
  expected: RunFixtureExpected;
}

export interface RecordRunFixtureInput {
  id: string;
  model: string;
  providerId?: string;
  runtime?: DeterministicRuntimeOptions;
  task: RunFixtureTask;
  /** Provider event streams, one array per model turn. */
  turns: AgentEvent[][];
  /** Tool results returned in call order. */
  toolResults?: Array<{
    name: string;
    input: unknown;
    content: string;
    isError?: boolean;
    metadata?: Record<string, unknown>;
  }>;
}

export type ReplayDriftKind = 'provider' | 'tool' | 'output';

/** Named error raised when replay diverges from the recorded fixture. */
export class ReplayDriftError extends Error {
  readonly kind: ReplayDriftKind;

  constructor(message: string, kind: ReplayDriftKind = 'output') {
    super(message);
    this.name = 'ReplayDriftError';
    this.kind = kind;
  }
}

/** Named error raised for malformed fixtures or invalid recording input. */
export class ReplayFixtureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayFixtureError';
  }
}

export interface RunFixtureReplayOutput {
  fixtureId: string;
  result: EvalResult;
  trajectory: TrajectoryRecord;
  digest: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Stable JSON: object keys sorted recursively, array order preserved. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (obj[key] === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stableStringify(obj[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function snapshotRequest(req: StreamRequest): RunFixtureRequest {
  const snapshot: RunFixtureRequest = {
    model: req.model,
    messages: cloneJson(req.messages),
  };
  if (req.tools !== undefined) snapshot.tools = cloneJson(req.tools);
  return snapshot;
}

function firstDiff(expected: unknown, actual: unknown, path = ''): string {
  if (stableStringify(expected) === stableStringify(actual)) return path || '(root)';
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length; index += 1) {
      if (index >= expected.length || index >= actual.length) {
        return `${path}[${index}] (length ${expected.length} -> ${actual.length})`;
      }
      if (stableStringify(expected[index]) !== stableStringify(actual[index])) {
        return firstDiff(expected[index], actual[index], `${path}[${index}]`);
      }
    }
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    for (const key of keys) {
      if (stableStringify(expected[key]) !== stableStringify(actual[key])) {
        return firstDiff(expected[key], actual[key], path ? `${path}.${key}` : key);
      }
    }
  }
  return path || '(root)';
}

function assertString(value: unknown, path: string, nonEmpty = false): string {
  if (typeof value !== 'string') throw new ReplayFixtureError(`${path}: expected a string`);
  if (nonEmpty && value.trim().length === 0) {
    throw new ReplayFixtureError(`${path}: expected a non-empty string`);
  }
  return value;
}

function assertFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ReplayFixtureError(`${path}: expected a finite number`);
  }
  return value;
}

function parseTask(raw: unknown, path: string): RunFixtureTask {
  if (!isRecord(raw)) throw new ReplayFixtureError(`${path}: expected an object`);
  const task: RunFixtureTask = {
    id: assertString(raw.id, `${path}.id`, true),
    prompt: assertString(raw.prompt, `${path}.prompt`, true),
  };
  if (raw.system !== undefined) task.system = assertString(raw.system, `${path}.system`);
  if (raw.maxTurns !== undefined) {
    if (typeof raw.maxTurns !== 'number' || !Number.isInteger(raw.maxTurns) || raw.maxTurns <= 0) {
      throw new ReplayFixtureError(`${path}.maxTurns: expected a positive integer`);
    }
    task.maxTurns = raw.maxTurns;
  }
  return task;
}

function parseUsage(raw: unknown, path: string): EvalUsage {
  if (!isRecord(raw)) throw new ReplayFixtureError(`${path}: expected an object`);
  return {
    inputTokens: assertFiniteNumber(raw.inputTokens, `${path}.inputTokens`),
    outputTokens: assertFiniteNumber(raw.outputTokens, `${path}.outputTokens`),
    costUsd: assertFiniteNumber(raw.costUsd, `${path}.costUsd`),
  };
}

function parseRequest(raw: unknown, path: string): RunFixtureRequest {
  if (!isRecord(raw)) throw new ReplayFixtureError(`${path}: expected an object`);
  if (!Array.isArray(raw.messages)) {
    throw new ReplayFixtureError(`${path}.messages: expected an array`);
  }
  const request: RunFixtureRequest = {
    model: assertString(raw.model, `${path}.model`, true),
    messages: raw.messages as Message[],
  };
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) throw new ReplayFixtureError(`${path}.tools: expected an array`);
    request.tools = raw.tools as ToolDefinition[];
  }
  return request;
}

/** Validate untrusted JSON as a v1 run-trace fixture. */
export function parseRunFixture(raw: unknown): RunTraceFixture {
  if (!isRecord(raw)) throw new ReplayFixtureError('fixture: expected an object');
  if (raw.schemaVersion !== 1) throw new ReplayFixtureError('fixture.schemaVersion: expected 1');
  if (!isRecord(raw.runtime)) throw new ReplayFixtureError('fixture.runtime: expected an object');
  if (!Array.isArray(raw.turns)) throw new ReplayFixtureError('fixture.turns: expected an array');
  if (!Array.isArray(raw.toolResults)) {
    throw new ReplayFixtureError('fixture.toolResults: expected an array');
  }
  if (!isRecord(raw.expected)) throw new ReplayFixtureError('fixture.expected: expected an object');
  if (typeof raw.expected.ok !== 'boolean') {
    throw new ReplayFixtureError('fixture.expected.ok: expected a boolean');
  }

  const turns: RunFixtureTurn[] = raw.turns.map((entry, index) => {
    const path = `fixture.turns[${index}]`;
    if (!isRecord(entry)) throw new ReplayFixtureError(`${path}: expected an object`);
    if (!Array.isArray(entry.events)) {
      throw new ReplayFixtureError(`${path}.events: expected an array`);
    }
    return {
      request: parseRequest(entry.request, `${path}.request`),
      events: entry.events as AgentEvent[],
    };
  });

  const toolResults: RunFixtureToolResult[] = raw.toolResults.map((entry, index) => {
    const path = `fixture.toolResults[${index}]`;
    if (!isRecord(entry)) throw new ReplayFixtureError(`${path}: expected an object`);
    if (typeof entry.isError !== 'boolean') {
      throw new ReplayFixtureError(`${path}.isError: expected a boolean`);
    }
    const result: RunFixtureToolResult = {
      name: assertString(entry.name, `${path}.name`, true),
      input: entry.input,
      content: assertString(entry.content, `${path}.content`),
      isError: entry.isError,
    };
    if (entry.metadata !== undefined) {
      if (!isRecord(entry.metadata)) {
        throw new ReplayFixtureError(`${path}.metadata: expected an object`);
      }
      result.metadata = entry.metadata;
    }
    return result;
  });

  const fixture: RunTraceFixture = {
    schemaVersion: 1,
    id: assertString(raw.id, 'fixture.id', true),
    model: assertString(raw.model, 'fixture.model', true),
    provider: assertString(raw.provider, 'fixture.provider', true),
    runtime: {
      startMs: assertFiniteNumber(raw.runtime.startMs, 'fixture.runtime.startMs'),
      stepMs: assertFiniteNumber(raw.runtime.stepMs, 'fixture.runtime.stepMs'),
      seed: assertFiniteNumber(raw.runtime.seed, 'fixture.runtime.seed'),
    },
    task: parseTask(raw.task, 'fixture.task'),
    turns,
    toolResults,
    expected: {
      ok: raw.expected.ok,
      reason: assertString(raw.expected.reason, 'fixture.expected.reason'),
      usage: parseUsage(raw.expected.usage, 'fixture.expected.usage'),
      digest: assertString(raw.expected.digest, 'fixture.expected.digest', true),
    },
  };
  return fixture;
}

export async function loadRunFixture(path: string): Promise<RunTraceFixture> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ReplayFixtureError(`${path}: ${message}`);
  }
  return parseRunFixture(raw);
}

export async function saveRunFixture(path: string, fixture: RunTraceFixture): Promise<void> {
  const validated = parseRunFixture(fixture);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
}

function providerRegistryFor(provider: Provider): ProviderRegistry {
  return { forModel: () => provider } as unknown as ProviderRegistry;
}

function runtimeOptions(input?: DeterministicRuntimeOptions): {
  startMs: number;
  stepMs: number;
  seed: number;
} {
  return {
    startMs: input?.startMs ?? Date.UTC(2026, 0, 1, 0, 0, 0, 0),
    stepMs: input?.stepMs ?? 1,
    seed: input?.seed ?? 1,
  };
}

function makeRuntime(options: { startMs: number; stepMs: number; seed: number }): RunRuntime {
  return createDeterministicRuntime(options);
}

function toEvalTask(task: RunFixtureTask): EvalTask {
  const evalTask: EvalTask = { id: task.id, prompt: task.prompt };
  if (task.system !== undefined) evalTask.system = task.system;
  if (task.maxTurns !== undefined) evalTask.maxTurns = task.maxTurns;
  return evalTask;
}

/**
 * Run the real agent loop once with a scripted provider/tool executor and
 * record the resulting trace as a fixture. No network or real tool runs.
 */
export async function recordRunFixture(input: RecordRunFixtureInput): Promise<RunTraceFixture> {
  if (input.turns.length === 0) {
    throw new ReplayFixtureError('recordRunFixture: at least one provider turn is required');
  }
  const runtimeConfig = runtimeOptions(input.runtime);
  const runtime = makeRuntime(runtimeConfig);
  const recordedTurns: RunFixtureTurn[] = [];
  const recordedToolResults: RunFixtureToolResult[] = [];
  const scriptedTools = input.toolResults ?? [];
  const controller = new AbortController();
  let turnIndex = 0;
  let toolIndex = 0;
  let scriptError: Error | undefined;

  const provider: Provider = {
    id: input.providerId ?? 'fixture-provider',
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(request: StreamRequest): AsyncIterableIterator<AgentEvent> {
      const events = input.turns[turnIndex] ?? [];
      recordedTurns.push({
        request: snapshotRequest(request),
        events: cloneJson(events),
      });
      turnIndex += 1;
      for (const event of events) yield cloneJson(event);
    },
  };

  const toolExecutor: ToolExecutor = {
    async execute(call): Promise<ToolResult> {
      const planned = scriptedTools[toolIndex];
      if (planned === undefined) {
        scriptError ??= new ReplayFixtureError(
          `recordRunFixture: no scripted tool result for call ${toolIndex} (${call.name})`,
        );
        controller.abort();
        throw scriptError;
      }
      if (
        planned.name !== call.name ||
        stableStringify(planned.input) !== stableStringify(call.input)
      ) {
        scriptError ??= new ReplayFixtureError(
          `recordRunFixture: scripted tool result ${toolIndex} does not match call ${call.name}`,
        );
        controller.abort();
        throw scriptError;
      }
      toolIndex += 1;
      const isError = planned.isError === true;
      const metadata = planned.metadata === undefined ? undefined : cloneJson(planned.metadata);
      recordedToolResults.push({
        name: call.name,
        input: cloneJson(call.input),
        content: planned.content,
        isError,
        ...(metadata !== undefined ? { metadata } : {}),
      });
      const result = {
        content: planned.content,
        isError,
        ...(metadata !== undefined ? { metadata } : {}),
      } as ToolResult;
      return result;
    },
  };

  const executor = createAgentLoopExecutor({
    model: input.model,
    providers: providerRegistryFor(provider),
    runtime,
    toolExecutor,
    signal: controller.signal,
  });
  const execution = await executor(toEvalTask(input.task));
  if (scriptError !== undefined) throw scriptError;
  if (execution.trajectory === undefined) {
    throw new ReplayFixtureError('recordRunFixture: agent loop produced no trajectory');
  }
  const usage = execution.result.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const digest = hashJson({ result: execution.result, trajectory: execution.trajectory });
  const fixture: RunTraceFixture = {
    schemaVersion: 1,
    id: input.id,
    model: input.model,
    provider: provider.id,
    runtime: runtimeConfig,
    task: { ...input.task },
    turns: recordedTurns,
    toolResults: recordedToolResults,
    expected: {
      ok: execution.result.ok,
      reason: execution.result.reason,
      usage,
      digest,
    },
  };
  return parseRunFixture(fixture);
}

/**
 * Replay a recorded fixture through the agent loop with the fixture's
 * injected clock/RNG. Throws {@link ReplayDriftError} on the first provider,
 * tool or output mismatch.
 */
export async function replayRunFixture(fixtureInput: RunTraceFixture): Promise<RunFixtureReplayOutput> {
  const fixture = parseRunFixture(fixtureInput);
  const runtime = makeRuntime(fixture.runtime);
  const controller = new AbortController();
  let turnIndex = 0;
  let toolIndex = 0;
  let firstDrift: ReplayDriftError | undefined;

  const provider: Provider = {
    id: fixture.provider,
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(request: StreamRequest): AsyncIterableIterator<AgentEvent> {
      const recorded = fixture.turns[turnIndex];
      if (recorded === undefined) {
        firstDrift ??= new ReplayDriftError(
          `provider response drift at turn ${turnIndex}: fixture has ${fixture.turns.length} turn(s)`,
          'provider',
        );
        controller.abort();
        throw firstDrift;
      }
      const actualRequest = snapshotRequest(request);
      if (stableStringify(recorded.request) !== stableStringify(actualRequest)) {
        const diff = firstDiff(recorded.request, actualRequest);
        firstDrift ??= new ReplayDriftError(
          `provider request drift at turn ${turnIndex}: ${diff}`,
          'provider',
        );
        controller.abort();
        throw firstDrift;
      }
      turnIndex += 1;
      for (const event of recorded.events) yield cloneJson(event);
    },
  };

  const toolExecutor: ToolExecutor = {
    async execute(call): Promise<ToolResult> {
      const recorded = fixture.toolResults[toolIndex];
      if (recorded === undefined) {
        firstDrift ??= new ReplayDriftError(
          `tool result drift at call ${toolIndex}: fixture has ${fixture.toolResults.length} result(s)`,
          'tool',
        );
        controller.abort();
        throw firstDrift;
      }
      const actualCall = { name: call.name, input: call.input };
      const expectedCall = { name: recorded.name, input: recorded.input };
      if (stableStringify(actualCall) !== stableStringify(expectedCall)) {
        const diff = firstDiff(expectedCall, actualCall);
        firstDrift ??= new ReplayDriftError(`tool call drift at call ${toolIndex}: ${diff}`, 'tool');
        controller.abort();
        throw firstDrift;
      }
      toolIndex += 1;
      const result = {
        content: recorded.content,
        isError: recorded.isError,
        ...(recorded.metadata !== undefined ? { metadata: cloneJson(recorded.metadata) } : {}),
      } as ToolResult;
      return result;
    },
  };

  const executor = createAgentLoopExecutor({
    model: fixture.model,
    providers: providerRegistryFor(provider),
    runtime,
    toolExecutor,
    signal: controller.signal,
  });
  const execution = await executor(toEvalTask(fixture.task));
  if (firstDrift !== undefined) throw firstDrift;
  if (turnIndex !== fixture.turns.length) {
    throw new ReplayDriftError(
      `provider response drift: fixture recorded ${fixture.turns.length} turn(s), replay used ${turnIndex}`,
      'provider',
    );
  }
  if (toolIndex !== fixture.toolResults.length) {
    throw new ReplayDriftError(
      `tool result drift: fixture recorded ${fixture.toolResults.length} result(s), replay used ${toolIndex}`,
      'tool',
    );
  }
  if (execution.trajectory === undefined) {
    throw new ReplayFixtureError('replayRunFixture: agent loop produced no trajectory');
  }
  const digest = hashJson({ result: execution.result, trajectory: execution.trajectory });
  if (digest !== fixture.expected.digest) {
    throw new ReplayDriftError(
      `output drift: expected digest ${fixture.expected.digest} but replay produced ${digest}`,
      'output',
    );
  }
  return {
    fixtureId: fixture.id,
    result: execution.result,
    trajectory: execution.trajectory,
    digest,
  };
}

/** Deterministic JSON text for a replay output; equal runs are byte-identical. */
export function serializeReplayOutput(output: RunFixtureReplayOutput): string {
  return JSON.stringify(output, null, 2);
}

// Re-exported type guard for callers that classify replay failures.
export function isReplayDriftError(error: unknown): error is ReplayDriftError {
  return error instanceof ReplayDriftError;
}

export type { StopReason };

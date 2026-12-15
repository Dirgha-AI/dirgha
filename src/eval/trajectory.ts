// Licensed under the Apache License, Version 2.0.

/**
 * Agent trajectory records: the ordered evidence log of a single eval run.
 *
 * A trajectory holds every step the agent produced (messages, tool calls,
 * tool results, usage samples and errors) with a 0-based index and a
 * timestamp, plus the run identity and cumulative usage. Steps are appended
 * with {@link appendStep}, usage is accumulated with {@link addUsage}, and
 * the run is closed with {@link finalizeTrajectory}.
 *
 * {@link parseTrajectory} validates untrusted JSON (for example a stored
 * trajectory file) and throws {@link TrajectoryError} with a path-like
 * message naming the first offending field.
 */

import type { EvalUsage } from './types.js';

export type TrajectoryStepType = 'message' | 'tool_call' | 'tool_result' | 'usage' | 'error';

/** Trajectory usage is the shared {@link EvalUsage} shape; the old name is kept. */
export type TrajectoryUsage = EvalUsage;

export interface TrajectoryStep {
  index: number;
  at: string;
  type: TrajectoryStepType;
  role?: 'system' | 'user' | 'assistant' | 'tool';
  content?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: string;
  ok?: boolean;
  usage?: TrajectoryUsage;
}

export interface TrajectoryRecord {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  suite: string;
  model: string;
  provider?: string;
  startedAt: string;
  endedAt?: string;
  ok?: boolean;
  reason?: string;
  steps: TrajectoryStep[];
  usage: TrajectoryUsage;
  fingerprint?: Record<string, string | number | boolean>;
}

export class TrajectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrajectoryError';
  }
}

export function createTrajectory(input: {
  runId: string;
  taskId: string;
  suite: string;
  model: string;
  provider?: string;
  startedAt?: string;
  fingerprint?: Record<string, string | number | boolean>;
}): TrajectoryRecord {
  const record: TrajectoryRecord = {
    schemaVersion: 1,
    runId: input.runId,
    taskId: input.taskId,
    suite: input.suite,
    model: input.model,
    startedAt: input.startedAt ?? new Date().toISOString(),
    steps: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
  if (input.provider !== undefined) record.provider = input.provider;
  if (input.fingerprint !== undefined) record.fingerprint = { ...input.fingerprint };
  return record;
}

export function appendStep(
  record: TrajectoryRecord,
  step: Omit<TrajectoryStep, 'index' | 'at'> & { at?: string },
): TrajectoryStep {
  const appended: TrajectoryStep = {
    ...step,
    index: record.steps.length,
    at: step.at ?? new Date().toISOString(),
  };
  record.steps.push(appended);
  return appended;
}

export function addUsage(record: TrajectoryRecord, usage: Partial<TrajectoryUsage>): void {
  record.usage.inputTokens = addUsageValue(record.usage.inputTokens, usage.inputTokens);
  record.usage.outputTokens = addUsageValue(record.usage.outputTokens, usage.outputTokens);
  record.usage.costUsd = addUsageValue(record.usage.costUsd, usage.costUsd);
}

export function finalizeTrajectory(
  record: TrajectoryRecord,
  outcome: { ok: boolean; reason: string; endedAt?: string },
): TrajectoryRecord {
  record.endedAt = outcome.endedAt ?? new Date().toISOString();
  record.ok = outcome.ok;
  record.reason = outcome.reason;
  return record;
}

export function parseTrajectory(raw: unknown): TrajectoryRecord {
  const obj = asObject(raw, 'trajectory');
  if (obj.schemaVersion !== 1) fail('schemaVersion', 'expected 1');
  const steps = obj.steps;
  if (!Array.isArray(steps)) fail('steps', 'expected an array');

  const record: TrajectoryRecord = {
    schemaVersion: 1,
    runId: readRequiredString(obj, 'runId', 'runId'),
    taskId: readRequiredString(obj, 'taskId', 'taskId'),
    suite: readRequiredString(obj, 'suite', 'suite'),
    model: readRequiredString(obj, 'model', 'model'),
    startedAt: readRequiredString(obj, 'startedAt', 'startedAt'),
    steps: steps.map((step: unknown, i: number) => parseStep(step, `steps[${i}]`)),
    usage: parseUsage(obj.usage, 'usage'),
  };

  const provider = readOptionalString(obj, 'provider', 'provider');
  if (provider !== undefined) record.provider = provider;
  const endedAt = readOptionalString(obj, 'endedAt', 'endedAt');
  if (endedAt !== undefined) record.endedAt = endedAt;
  if (obj.ok !== undefined) {
    if (typeof obj.ok !== 'boolean') fail('ok', 'expected a boolean');
    record.ok = obj.ok;
  }
  const reason = readOptionalString(obj, 'reason', 'reason');
  if (reason !== undefined) record.reason = reason;
  if (obj.fingerprint !== undefined) {
    record.fingerprint = parseFingerprint(obj.fingerprint, 'fingerprint');
  }
  return record;
}

const STEP_TYPES: readonly TrajectoryStepType[] = [
  'message',
  'tool_call',
  'tool_result',
  'usage',
  'error',
];

type TrajectoryRole = NonNullable<TrajectoryStep['role']>;

const STEP_ROLES: readonly TrajectoryRole[] = ['system', 'user', 'assistant', 'tool'];

function addUsageValue(current: number, delta: number | undefined): number {
  return clampUsage(current) + clampUsage(delta);
}

function clampUsage(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

function fail(path: string, message: string): never {
  throw new TrajectoryError(`${path}: ${message}`);
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'expected an object');
  }
  return value as Record<string, unknown>;
}

function readRequiredString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, 'expected a non-empty string');
  }
  return value;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(path, 'expected a string');
  return value;
}

function parseStep(raw: unknown, path: string): TrajectoryStep {
  const obj = asObject(raw, path);
  const index = obj.index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
    fail(`${path}.index`, 'expected a non-negative integer');
  }
  const step: TrajectoryStep = {
    index,
    at: readRequiredString(obj, 'at', `${path}.at`),
    type: parseStepType(obj, `${path}.type`),
  };

  const role = parseStepRole(obj, `${path}.role`);
  if (role !== undefined) step.role = role;
  const content = readOptionalString(obj, 'content', `${path}.content`);
  if (content !== undefined) step.content = content;
  const toolName = readOptionalString(obj, 'toolName', `${path}.toolName`);
  if (toolName !== undefined) step.toolName = toolName;
  if (obj.toolInput !== undefined) step.toolInput = obj.toolInput;
  const toolOutput = readOptionalString(obj, 'toolOutput', `${path}.toolOutput`);
  if (toolOutput !== undefined) step.toolOutput = toolOutput;
  if (obj.ok !== undefined) {
    if (typeof obj.ok !== 'boolean') fail(`${path}.ok`, 'expected a boolean');
    step.ok = obj.ok;
  }
  if (obj.usage !== undefined) step.usage = parseUsage(obj.usage, `${path}.usage`);
  return step;
}

function parseStepType(obj: Record<string, unknown>, path: string): TrajectoryStepType {
  const value = obj.type;
  if (typeof value !== 'string' || !STEP_TYPES.includes(value as TrajectoryStepType)) {
    fail(path, `expected one of ${STEP_TYPES.join(', ')}`);
  }
  return value as TrajectoryStepType;
}

function parseStepRole(obj: Record<string, unknown>, path: string): TrajectoryRole | undefined {
  const value = obj.role;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !STEP_ROLES.includes(value as TrajectoryRole)) {
    fail(path, `expected one of ${STEP_ROLES.join(', ')}`);
  }
  return value as TrajectoryRole;
}

function parseUsage(raw: unknown, path: string): TrajectoryUsage {
  const obj = asObject(raw, path);
  return {
    inputTokens: parseUsageNumber(obj, 'inputTokens', `${path}.inputTokens`),
    outputTokens: parseUsageNumber(obj, 'outputTokens', `${path}.outputTokens`),
    costUsd: parseUsageNumber(obj, 'costUsd', `${path}.costUsd`),
  };
}

function parseUsageNumber(obj: Record<string, unknown>, key: string, path: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(path, 'expected a non-negative finite number');
  }
  return value;
}

function parseFingerprint(raw: unknown, path: string): Record<string, string | number | boolean> {
  const obj = asObject(raw, path);
  const fingerprint: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string' || typeof value === 'boolean') {
      fingerprint[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      fingerprint[key] = value;
    } else {
      fail(`${path}.${key}`, 'expected a string, finite number, or boolean');
    }
  }
  return fingerprint;
}

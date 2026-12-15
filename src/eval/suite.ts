// Licensed under the Apache License, Version 2.0.

/**
 * Eval suite manifests. A suite is a JSON document listing the tasks an
 * eval run should execute; `toEvalTasks` converts it to the runtime
 * `EvalTask` shape consumed by the harness. Validation is strict and every
 * error names the offending field path (for example `tasks[2].id`).
 */

import { readFile } from 'node:fs/promises';
import { isAbsolute, normalize, sep } from 'node:path';
import type { ArtifactCheck, EvalTask } from './types.js';

export interface EvalTaskSpec {
  id: string;
  prompt: string;
  system?: string;
  tags?: string[];
  expectedArtifact?: ArtifactCheck;
  acceptCommand?: string;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface EvalSuite {
  schemaVersion: 1;
  name: string;
  description?: string;
  tasks: EvalTaskSpec[];
}

export class EvalSuiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalSuiteError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, path: string, nonEmpty = false): string {
  if (typeof value !== 'string') throw new EvalSuiteError(`${path}: expected a string`);
  if (nonEmpty && value.trim().length === 0) {
    throw new EvalSuiteError(`${path}: expected a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, path);
}

function optionalStringArray(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new EvalSuiteError(`${path}: expected an array of strings`);
  return value.map((entry, index) => requireString(entry, `${path}[${index}]`));
}

function optionalPositiveInteger(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new EvalSuiteError(`${path}: expected a positive integer`);
  }
  return value;
}

function parseArtifactPath(value: unknown, path: string): string {
  const artifactPath = requireString(value, path, true);
  if (isAbsolute(artifactPath)) {
    throw new EvalSuiteError(`${path}: expected a relative path`);
  }
  const normalized = normalize(artifactPath);
  if (normalized === '..' || normalized.startsWith(`..${sep}`) || isAbsolute(normalized)) {
    throw new EvalSuiteError(`${path}: expected a path inside the suite root`);
  }
  return artifactPath;
}

function parseArtifact(value: unknown, path: string): ArtifactCheck {
  if (!isRecord(value)) throw new EvalSuiteError(`${path}: expected an object`);
  const artifact: ArtifactCheck = {
    path: parseArtifactPath(value.path, `${path}.path`),
  };
  const containsAnyOf = optionalStringArray(value.containsAnyOf, `${path}.containsAnyOf`);
  if (containsAnyOf !== undefined) artifact.containsAnyOf = containsAnyOf;
  const excludes = optionalStringArray(value.excludes, `${path}.excludes`);
  if (excludes !== undefined) artifact.excludes = excludes;
  const maxBytes = optionalPositiveInteger(value.maxBytes, `${path}.maxBytes`);
  if (maxBytes !== undefined) artifact.maxBytes = maxBytes;
  return artifact;
}

function parseTask(value: unknown, path: string): EvalTaskSpec {
  if (!isRecord(value)) throw new EvalSuiteError(`${path}: expected an object`);
  const task: EvalTaskSpec = {
    id: requireString(value.id, `${path}.id`, true),
    prompt: requireString(value.prompt, `${path}.prompt`, true),
  };
  const system = optionalString(value.system, `${path}.system`);
  if (system !== undefined) task.system = system;
  const tags = optionalStringArray(value.tags, `${path}.tags`);
  if (tags !== undefined) task.tags = tags;
  if (value.expectedArtifact !== undefined) {
    task.expectedArtifact = parseArtifact(value.expectedArtifact, `${path}.expectedArtifact`);
  }
  const acceptCommand = optionalString(value.acceptCommand, `${path}.acceptCommand`);
  if (acceptCommand !== undefined) task.acceptCommand = acceptCommand;
  const maxTurns = optionalPositiveInteger(value.maxTurns, `${path}.maxTurns`);
  if (maxTurns !== undefined) task.maxTurns = maxTurns;
  const timeoutMs = optionalPositiveInteger(value.timeoutMs, `${path}.timeoutMs`);
  if (timeoutMs !== undefined) task.timeoutMs = timeoutMs;
  return task;
}

export function parseEvalSuite(raw: unknown): EvalSuite {
  if (!isRecord(raw)) throw new EvalSuiteError('suite: expected an object');
  if (raw.schemaVersion !== 1) {
    throw new EvalSuiteError('suite.schemaVersion: expected 1');
  }
  const name = requireString(raw.name, 'suite.name', true);
  const description = optionalString(raw.description, 'suite.description');
  if (!Array.isArray(raw.tasks)) {
    throw new EvalSuiteError('suite.tasks: expected an array');
  }
  const seen = new Set<string>();
  const tasks = raw.tasks.map((entry, index) => {
    const task = parseTask(entry, `tasks[${index}]`);
    if (seen.has(task.id)) {
      throw new EvalSuiteError(`tasks[${index}].id: duplicate task id "${task.id}"`);
    }
    seen.add(task.id);
    return task;
  });
  const suite: EvalSuite = { schemaVersion: 1, name, tasks };
  if (description !== undefined) suite.description = description;
  return suite;
}

export async function loadEvalSuite(path: string): Promise<EvalSuite> {
  const text = await readFile(path, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EvalSuiteError(`${path}: invalid JSON (${reason})`);
  }
  return parseEvalSuite(raw);
}

export function toEvalTasks(suite: EvalSuite): EvalTask[] {
  return suite.tasks.map(task => {
    const evalTask: EvalTask = { id: task.id, prompt: task.prompt };
    if (task.system !== undefined) evalTask.system = task.system;
    if (task.tags !== undefined) evalTask.tags = [...task.tags];
    if (task.expectedArtifact !== undefined) {
      evalTask.expectedArtifact = copyArtifact(task.expectedArtifact);
    }
    if (task.acceptCommand !== undefined) evalTask.acceptCommand = task.acceptCommand;
    if (task.maxTurns !== undefined) evalTask.maxTurns = task.maxTurns;
    if (task.timeoutMs !== undefined) evalTask.timeoutMs = task.timeoutMs;
    return evalTask;
  });
}

/** Copy an artifact check (including its arrays) so callers cannot mutate the suite. */
function copyArtifact(artifact: ArtifactCheck): ArtifactCheck {
  const copy: ArtifactCheck = { path: artifact.path };
  if (artifact.containsAnyOf !== undefined) copy.containsAnyOf = [...artifact.containsAnyOf];
  if (artifact.excludes !== undefined) copy.excludes = [...artifact.excludes];
  if (artifact.maxBytes !== undefined) copy.maxBytes = artifact.maxBytes;
  return copy;
}

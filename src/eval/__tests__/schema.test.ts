// Licensed under the Apache License, Version 2.0.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EVAL_REPORT_SCHEMA,
  EVAL_SUITE_SCHEMA,
  TRAJECTORY_SCHEMA,
  validateAgainstSchema,
  type JsonSchema,
} from '../schema.js';
import { parseEvalSuite } from '../suite.js';
import { parseTrajectory } from '../trajectory.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';

function readSmokeDataset(): unknown {
  const path = fileURLToPath(
    new URL('../../../datasets/eval/regression-smoke.json', import.meta.url),
  );
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function goodReport(): Record<string, unknown> {
  return {
    suite: 'regression-smoke',
    model: 'fixture-model',
    runAt: FIXED_NOW,
    total: 2,
    passed: 1,
    failed: 1,
    durationMs: 42,
    results: [
      {
        taskId: 'task-1',
        ok: true,
        reason: 'pass',
        durationMs: 12,
        usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.01 },
      },
      { taskId: 'task-2', ok: false, reason: 'artifact missing', durationMs: 30 },
    ],
  };
}

function goodTrajectory(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: 'run-1',
    taskId: 'task-1',
    suite: 'unit',
    model: 'fixture-model',
    provider: 'fixture',
    startedAt: FIXED_NOW,
    endedAt: FIXED_NOW,
    ok: true,
    reason: 'pass',
    steps: [
      { index: 0, at: FIXED_NOW, type: 'message', role: 'user', content: 'hello' },
      { index: 1, at: FIXED_NOW, type: 'tool_call', toolName: 'read', toolInput: { path: 'a.txt' } },
      {
        index: 2,
        at: FIXED_NOW,
        type: 'usage',
        usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.5 },
      },
    ],
    usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.5 },
    fingerprint: { gitSha: 'abc123', dirty: false, tasks: 3 },
  };
}

describe('validateAgainstSchema', () => {
  const nested: JsonSchema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            maxTurns: { type: 'integer' },
          },
        },
      },
    },
  };

  it('accepts a value that matches a nested schema', () => {
    expect(
      validateAgainstSchema({ name: 'suite', tasks: [{ id: 'a', maxTurns: 2 }] }, nested),
    ).toEqual([]);
  });

  it('reports the JSON path of every nested error', () => {
    expect(
      validateAgainstSchema(
        { name: 7, tasks: [{ id: 'a', maxTurns: 2.5 }, { maxTurns: 1 }] },
        nested,
      ),
    ).toEqual([
      '$.name: expected string',
      '$.tasks[0].maxTurns: expected integer',
      '$.tasks[1]: missing required property "id"',
    ]);
  });

  it('rejects the wrong container types', () => {
    expect(validateAgainstSchema([], { type: 'object' })).toEqual(['$: expected object']);
    expect(validateAgainstSchema(null, { type: 'object' })).toEqual(['$: expected object']);
    expect(validateAgainstSchema({}, { type: 'array' })).toEqual(['$: expected array']);
  });

  it('enforces enum values', () => {
    const schema: JsonSchema = { type: 'string', enum: ['a', 'b'] };
    expect(validateAgainstSchema('a', schema)).toEqual([]);
    expect(validateAgainstSchema('c', schema)).toEqual(['$: expected one of "a", "b"']);
  });

  it('distinguishes integer from number', () => {
    expect(validateAgainstSchema(1.5, { type: 'integer' })).toEqual(['$: expected integer']);
    expect(validateAgainstSchema(1.5, { type: 'number' })).toEqual([]);
    expect(validateAgainstSchema(Number.NaN, { type: 'number' })).toEqual(['$: expected number']);
  });

  it('treats description as an annotation only', () => {
    expect(validateAgainstSchema('x', { type: 'string', description: 'ignored' })).toEqual([]);
  });

  it('allows properties the schema does not mention', () => {
    const schema: JsonSchema = { type: 'object', properties: { a: { type: 'string' } } };
    expect(validateAgainstSchema({ a: 'x', b: 1 }, schema)).toEqual([]);
  });
});

describe('EVAL_SUITE_SCHEMA', () => {
  it('accepts the committed regression-smoke dataset', () => {
    expect(validateAgainstSchema(readSmokeDataset(), EVAL_SUITE_SCHEMA)).toEqual([]);
  });

  it('agrees with parseEvalSuite on the committed dataset', () => {
    expect(() => parseEvalSuite(readSmokeDataset())).not.toThrow();
  });

  it('accepts a minimal suite', () => {
    expect(
      validateAgainstSchema({ schemaVersion: 1, name: 'empty', tasks: [] }, EVAL_SUITE_SCHEMA),
    ).toEqual([]);
  });

  it('allows unknown fields, matching the loader that drops them', () => {
    const suite = { schemaVersion: 1, name: 'extra', tasks: [], extra: true };
    expect(validateAgainstSchema(suite, EVAL_SUITE_SCHEMA)).toEqual([]);
  });

  it('rejects a bad schema version and a malformed task', () => {
    const suite = {
      schemaVersion: 2,
      name: 'bad',
      tasks: [{ id: 'a', prompt: 'p', expectedArtifact: { path: 7 }, maxTurns: 0.5 }],
    };
    expect(validateAgainstSchema(suite, EVAL_SUITE_SCHEMA)).toEqual([
      '$.schemaVersion: expected one of 1',
      '$.tasks[0].expectedArtifact.path: expected string',
      '$.tasks[0].maxTurns: expected integer',
    ]);
  });

  it('rejects a suite without a task list', () => {
    expect(validateAgainstSchema({ schemaVersion: 1, name: 'x' }, EVAL_SUITE_SCHEMA)).toEqual([
      '$: missing required property "tasks"',
    ]);
  });
});

describe('EVAL_REPORT_SCHEMA', () => {
  it('accepts a good report', () => {
    expect(validateAgainstSchema(goodReport(), EVAL_REPORT_SCHEMA)).toEqual([]);
  });

  it('rejects a malformed result', () => {
    const report = goodReport();
    const results = report.results as Record<string, unknown>[];
    results[0].ok = 'yes';
    expect(validateAgainstSchema(report, EVAL_REPORT_SCHEMA)).toEqual([
      '$.results[0].ok: expected boolean',
    ]);
  });

  it('rejects a report without results', () => {
    const report = goodReport();
    delete report.results;
    expect(validateAgainstSchema(report, EVAL_REPORT_SCHEMA)).toEqual([
      '$: missing required property "results"',
    ]);
  });

  it('rejects incomplete usage', () => {
    const report = goodReport();
    const results = report.results as Record<string, unknown>[];
    results[0].usage = { inputTokens: 3 };
    expect(validateAgainstSchema(report, EVAL_REPORT_SCHEMA)).toEqual([
      '$.results[0].usage: missing required property "outputTokens"',
      '$.results[0].usage: missing required property "costUsd"',
    ]);
  });
});

describe('TRAJECTORY_SCHEMA', () => {
  it('accepts a good trajectory', () => {
    expect(validateAgainstSchema(goodTrajectory(), TRAJECTORY_SCHEMA)).toEqual([]);
  });

  it('agrees with parseTrajectory on the good record', () => {
    expect(() => parseTrajectory(goodTrajectory())).not.toThrow();
  });

  it('rejects an unknown step type', () => {
    const record = goodTrajectory();
    const steps = record.steps as Record<string, unknown>[];
    steps[1].type = 'thought';
    expect(validateAgainstSchema(record, TRAJECTORY_SCHEMA)).toEqual([
      '$.steps[1].type: expected one of "message", "tool_call", "tool_result", "usage", "error"',
    ]);
  });

  it('rejects a record without usage', () => {
    const record = goodTrajectory();
    delete record.usage;
    expect(validateAgainstSchema(record, TRAJECTORY_SCHEMA)).toEqual([
      '$: missing required property "usage"',
    ]);
  });

  it('rejects a bad schema version', () => {
    const record = goodTrajectory();
    record.schemaVersion = 2;
    expect(validateAgainstSchema(record, TRAJECTORY_SCHEMA)).toEqual([
      '$.schemaVersion: expected one of 1',
    ]);
  });
});

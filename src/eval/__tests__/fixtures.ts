// Licensed under the Apache License, Version 2.0.

import type { EvalReport, EvalResult, EvalTask } from '../types.js';

/**
 * Fixed timestamp for deterministic eval fixtures. Never read the wall clock.
 */
export const FIXED_NOW = '2026-12-15T00:00:00.000Z';

export function makeEvalTask(overrides: Partial<EvalTask> = {}): EvalTask {
  return {
    id: 'task-1',
    prompt: 'fixture prompt',
    ...overrides,
  };
}

export function makeEvalResult(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    taskId: 'task-1',
    ok: true,
    reason: 'pass',
    durationMs: 1,
    ...overrides,
  };
}

export function makeEvalReport(overrides: Partial<EvalReport> = {}): EvalReport {
  const results = overrides.results ?? [makeEvalResult()];
  return {
    suite: 'fixture',
    model: 'fixture-model',
    runAt: FIXED_NOW,
    total: results.length,
    passed: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    durationMs: 1,
    ...overrides,
    results,
  };
}

// Licensed under the Apache License, Version 2.0.

/**
 * Trajectory replay: derive an eval report from a stored JSON Lines
 * trajectory file without calling a model or any tool.
 *
 * {@link replayTrajectory} turns one {@link TrajectoryRecord} into an
 * {@link EvalResult}. A finalized record (one that carries the final `ok`
 * flag) keeps its own verdict and reason; an unfinalized record counts as a
 * failure with a clear reason so a truncated run can never look like a pass.
 *
 * Two fields cannot be recovered from a trajectory:
 * - `durationMs` is `0` for every result, because steps carry timestamps but
 *   no per-step durations and wall-clock deltas would be nondeterministic.
 * - The report `runAt` is the latest recorded timestamp in the file (or the
 *   Unix epoch for an empty file), not the replay time, so replaying the
 *   same file twice yields the same report.
 *
 * {@link replayTrajectories} reads the file through the persistence
 * boundary ({@link readTrajectoriesJsonl}), so every line is validated
 * before it is replayed.
 */

import { readTrajectoriesJsonl } from './trajectory-io.js';
import type { TrajectoryRecord } from './trajectory.js';
import type { EvalReport, EvalResult } from './types.js';

const EPOCH = new Date(0).toISOString();

/** Reason used when a record was never finalized. */
export const UNFINALIZED_REASON = 'unfinalized trajectory: missing final outcome';

/** Derive one eval result from a stored trajectory. */
export function replayTrajectory(record: TrajectoryRecord): EvalResult {
  const result: EvalResult = {
    taskId: record.taskId,
    ok: record.ok === true,
    reason: record.ok === undefined ? UNFINALIZED_REASON : recordedReason(record),
    durationMs: 0,
    usage: {
      inputTokens: record.usage.inputTokens,
      outputTokens: record.usage.outputTokens,
      costUsd: record.usage.costUsd,
    },
  };
  return result;
}

/**
 * Replay a JSON Lines trajectory file into a `replay` report. Results keep
 * file order; totals are derived from them. `model` lists the distinct
 * models in file order, or `unknown` for an empty file.
 */
export async function replayTrajectories(path: string): Promise<EvalReport> {
  const records = await readTrajectoriesJsonl(path);
  const results = records.map((record) => replayTrajectory(record));
  const passed = results.filter((result) => result.ok).length;
  return {
    suite: 'replay',
    model: replayModel(records),
    runAt: replayRunAt(records),
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
    results,
  };
}

function recordedReason(record: TrajectoryRecord): string {
  const reason = record.reason?.trim();
  if (reason !== undefined && reason.length > 0) return reason;
  return record.ok === true ? 'pass' : 'fail';
}

function replayModel(records: TrajectoryRecord[]): string {
  const models = [...new Set(records.map((record) => record.model))];
  return models.length === 0 ? 'unknown' : models.join(', ');
}

function replayRunAt(records: TrajectoryRecord[]): string {
  let latest: string | undefined;
  for (const record of records) {
    for (const at of [record.startedAt, record.endedAt]) {
      if (at !== undefined && (latest === undefined || at > latest)) latest = at;
    }
  }
  return latest ?? EPOCH;
}

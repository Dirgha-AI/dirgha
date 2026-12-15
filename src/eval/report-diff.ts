// Licensed under the Apache License, Version 2.0.

/**
 * Report diffing for eval runs. Compares a baseline EvalReport with a
 * candidate EvalReport task by task and buckets each task as improved,
 * regressed, unchanged, added, or removed.
 */

import type { EvalReport } from './types.js';

export interface TaskDiff {
  taskId: string;
  baseline: 'pass' | 'fail' | 'missing';
  candidate: 'pass' | 'fail' | 'missing';
  change: 'improved' | 'regressed' | 'unchanged' | 'added' | 'removed';
}

export interface ReportDiff {
  baselineSuite: string;
  candidateSuite: string;
  improved: TaskDiff[];
  regressed: TaskDiff[];
  unchanged: TaskDiff[];
  added: TaskDiff[];
  removed: TaskDiff[];
}

type TaskStatus = 'pass' | 'fail';

function statusOf(ok: boolean): TaskStatus {
  return ok ? 'pass' : 'fail';
}

function indexById(report: EvalReport, label: 'baseline' | 'candidate'): Map<string, TaskStatus> {
  const byId = new Map<string, TaskStatus>();
  for (const result of report.results) {
    if (byId.has(result.taskId)) {
      throw new Error(`duplicate task id in ${label} report: ${result.taskId}`);
    }
    byId.set(result.taskId, statusOf(result.ok));
  }
  return byId;
}

export function diffReports(baseline: EvalReport, candidate: EvalReport): ReportDiff {
  const baselineById = indexById(baseline, 'baseline');
  const candidateById = indexById(candidate, 'candidate');
  const diff: ReportDiff = {
    baselineSuite: baseline.suite,
    candidateSuite: candidate.suite,
    improved: [],
    regressed: [],
    unchanged: [],
    added: [],
    removed: [],
  };

  for (const [taskId, baselineStatus] of baselineById) {
    const candidateStatus = candidateById.get(taskId);
    if (candidateStatus === undefined) {
      diff.removed.push({ taskId, baseline: baselineStatus, candidate: 'missing', change: 'removed' });
    } else if (baselineStatus === candidateStatus) {
      diff.unchanged.push({ taskId, baseline: baselineStatus, candidate: candidateStatus, change: 'unchanged' });
    } else if (baselineStatus === 'fail') {
      diff.improved.push({ taskId, baseline: baselineStatus, candidate: candidateStatus, change: 'improved' });
    } else {
      diff.regressed.push({ taskId, baseline: baselineStatus, candidate: candidateStatus, change: 'regressed' });
    }
  }

  for (const [taskId, candidateStatus] of candidateById) {
    if (baselineById.has(taskId)) continue;
    diff.added.push({ taskId, baseline: 'missing', candidate: candidateStatus, change: 'added' });
  }

  return diff;
}

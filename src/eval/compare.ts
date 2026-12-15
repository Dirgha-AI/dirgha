// Licensed under the Apache License, Version 2.0.

/**
 * One-call comparison of two eval reports. Composes `diffReports`,
 * `evaluateGate` and `renderSummary` into a single outcome plus a Markdown
 * block with the improved, regressed, added and removed tables.
 */

import { evaluateGate, type GateDecision, type GatePolicy } from './gate.js';
import { diffReports, type ReportDiff, type TaskDiff } from './report-diff.js';
import { renderSummary } from './reporter.js';
import type { EvalReport } from './types.js';

export interface CompareInput {
  baseline: EvalReport;
  candidate: EvalReport;
  baselineCostUsd?: number;
  candidateCostUsd?: number;
  policy?: GatePolicy;
}

export interface CompareOutcome {
  diff: ReportDiff;
  gate: GateDecision;
  markdown: string;
}

function renderDiffTable(title: string, rows: TaskDiff[]): string[] {
  const lines = [`### ${title} (${rows.length})`, ''];
  if (rows.length === 0) {
    lines.push('_none_');
    return lines;
  }
  lines.push('| Task | Baseline | Candidate |', '| --- | --- | --- |');
  for (const row of rows) {
    lines.push(`| \`${row.taskId}\` | ${row.baseline} | ${row.candidate} |`);
  }
  return lines;
}

/**
 * Markdown block for a comparison: the candidate summary (with the gate
 * decision) followed by one table per non-unchanged bucket. Unchanged tasks
 * are omitted on purpose; the summary already carries the pass rate.
 */
function renderComparison(diff: ReportDiff, candidate: EvalReport, gate: GateDecision): string {
  return [
    `# Eval comparison: ${diff.baselineSuite} -> ${diff.candidateSuite}`,
    '',
    renderSummary(candidate, { gate }),
    '',
    ...renderDiffTable('Improved', diff.improved),
    '',
    ...renderDiffTable('Regressed', diff.regressed),
    '',
    ...renderDiffTable('Added', diff.added),
    '',
    ...renderDiffTable('Removed', diff.removed),
  ].join('\n');
}

/**
 * Compare a baseline report with a candidate report: bucket the task
 * changes, evaluate the gate policy (with optional run costs), and render
 * the Markdown block. Throws on duplicate task ids within one report, the
 * same policy as `diffReports` and `evaluateGate`.
 */
export function compareReports(input: CompareInput): CompareOutcome {
  const diff = diffReports(input.baseline, input.candidate);
  const gate = evaluateGate(
    {
      baseline: input.baseline,
      candidate: input.candidate,
      ...(input.baselineCostUsd === undefined ? {} : { baselineCostUsd: input.baselineCostUsd }),
      ...(input.candidateCostUsd === undefined ? {} : { candidateCostUsd: input.candidateCostUsd }),
    },
    input.policy,
  );
  return { diff, gate, markdown: renderComparison(diff, input.candidate, gate) };
}

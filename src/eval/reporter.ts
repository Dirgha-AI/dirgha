/**
 * Eval report renderer. Emits a compact Markdown summary plus optional
 * JSON persistence.
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fingerprintKey, type EvalFingerprint } from './fingerprint.js';
import type { GateDecision } from './gate.js';
import { redactValue } from './redact.js';
import { mean, percentile, wilsonInterval } from './stats.js';
import type { EvalReport } from './types.js';

export interface ReportExtras {
  fingerprint?: EvalFingerprint;
  gate?: GateDecision;
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatMs(value: number): string {
  return `${value.toFixed(1)}ms`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

/**
 * Compact Markdown block over a report: pass rate with its Wilson 95%
 * interval, mean/p50/p95 task duration, total cost when any result reports
 * usage, and the optional fingerprint key and gate decision.
 */
export function renderSummary(report: EvalReport, extras: ReportExtras = {}): string {
  const interval = wilsonInterval(report.passed, report.total);
  const durations = report.results.map(result => result.durationMs);
  const lines = [
    `## Summary`,
    ``,
    `- pass rate: ${report.passed}/${report.total} (${formatPct(interval.rate)}, 95% CI ${formatPct(interval.low)}-${formatPct(interval.high)})`,
    `- duration: mean ${formatMs(mean(durations))}, p50 ${formatMs(percentile(durations, 0.5))}, p95 ${formatMs(percentile(durations, 0.95))}`,
  ];
  const costs = report.results.flatMap(result =>
    result.usage === undefined ? [] : [result.usage.costUsd],
  );
  if (costs.length > 0) {
    lines.push(`- total cost: ${formatUsd(costs.reduce((sum, cost) => sum + cost, 0))}`);
  }
  if (extras.fingerprint !== undefined) {
    lines.push(`- fingerprint: \`${fingerprintKey(extras.fingerprint)}\``);
  }
  if (extras.gate !== undefined) {
    lines.push(`- gate: ${extras.gate.pass ? 'PASS' : 'FAIL'}`);
    for (const reason of extras.gate.reasons) {
      lines.push(`  - ${reason}`);
    }
  }
  return lines.join('\n');
}

export function renderMarkdown(report: EvalReport, extras?: ReportExtras): string {
  const passRate = report.total === 0 ? 0 : (report.passed / report.total) * 100;
  const lines = [
    `# Eval report: ${report.suite}`,
    ``,
    `- model: \`${report.model}\``,
    `- run: ${report.runAt}`,
    `- duration: ${report.durationMs}ms`,
    `- pass rate: ${report.passed}/${report.total} (${passRate.toFixed(1)}%)`,
    ``,
    `## Results`,
    ``,
    '| Task | Status | Duration | Reason |',
    '| --- | --- | --- | --- |',
  ];
  for (const r of report.results) {
    lines.push(`| \`${r.taskId}\` | ${r.ok ? 'pass' : 'fail'} | ${r.durationMs}ms | ${r.reason} |`);
  }
  lines.push('', renderSummary(report, extras));
  return lines.join('\n');
}

/**
 * Persist a report. Markdown paths get the full rendered document (summary
 * always, extras appended when supplied). JSON paths keep the exact
 * `EvalReport` shape for the old two-argument call and only wrap into
 * `{ report, extras }` when extras are supplied.
 *
 * This is a persistence boundary (SEC-01): report and extras are redacted
 * before either format is rendered or serialized, so a secret that reached a
 * result reason, a gate reason or a fingerprint field never lands on disk.
 */
export async function writeReport(
  path: string,
  report: EvalReport,
  extras?: ReportExtras,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const safeReport = redactValue(report) as EvalReport;
  const safeExtras = extras === undefined ? undefined : (redactValue(extras) as ReportExtras);
  if (path.endsWith('.md')) {
    await writeFile(path, renderMarkdown(safeReport, safeExtras), 'utf8');
  } else {
    const payload =
      safeExtras === undefined ? safeReport : { report: safeReport, extras: safeExtras };
    await writeFile(path, JSON.stringify(payload, null, 2), 'utf8');
  }
}

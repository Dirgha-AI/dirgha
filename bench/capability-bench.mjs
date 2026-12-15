#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Capability bench scorecard for EvalReport JSON files.
 *
 * Reads an EvalReport (src/eval/types.ts) and prints a scorecard: pass rate
 * with a 95% Wilson interval, p50/p95 task durations, total cost summed from
 * result usage, and the ids of failed tasks. `--json` switches stdout to the
 * machine-readable scorecard; `--out` always writes the JSON scorecard to a
 * file, whatever is printed.
 *
 * Zero dependencies, no network. `--self-test` runs an inline fixture and
 * asserts the computed numbers; the self-test is the test.
 *
 * Usage:
 *   node bench/capability-bench.mjs --report <path> [--out <path>] [--json]
 *   node bench/capability-bench.mjs --self-test
 */

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Two-sided 95% normal quantile, matching src/eval/stats.ts. */
const DEFAULT_Z = 1.959963984540054;

const USAGE = `Usage:
  node bench/capability-bench.mjs --report <path> [--out <path>] [--json]
  node bench/capability-bench.mjs --self-test

Options:
  --report <path>  EvalReport JSON file to score.
  --out <path>     Write the machine-readable scorecard JSON to <path>.
  --json           Print the scorecard as JSON instead of the text summary.
  --self-test      Run the inline fixture self-test and exit.
  -h, --help       Show this help.`;

class BenchError extends Error {}

/**
 * Wilson score interval for a binomial proportion. Mirrors
 * src/eval/stats.ts: all zeros for an empty sample, `successes` clamped into
 * `[0, total]`, bounds kept inside `[0, 1]`.
 */
function wilsonInterval(successes, total, z = DEFAULT_Z) {
  if (!Number.isFinite(total) || total <= 0) return { rate: 0, low: 0, high: 0 };
  const hits = Math.min(Math.max(Number.isFinite(successes) ? successes : 0, 0), total);
  const rate = hits / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (rate + z2 / (2 * total)) / denominator;
  const margin = (z / denominator) * Math.sqrt((rate * (1 - rate)) / total + z2 / (4 * total * total));
  return {
    rate,
    low: Math.max(0, Math.min(rate, center - margin)),
    high: Math.min(1, Math.max(rate, center + margin)),
  };
}

/**
 * Percentile with linear interpolation between sorted neighbours, `p` clamped
 * into `[0, 1]`. Does not mutate `values`; returns 0 when empty. Mirrors
 * src/eval/stats.ts.
 */
function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(Math.max(p, 0), 1);
  const rank = clamped * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

function validateReport(raw, source) {
  const fail = (message) => {
    throw new BenchError(`${source}: ${message}`);
  };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('EvalReport must be a JSON object');
  }
  if (typeof raw.suite !== 'string' || raw.suite.length === 0) fail('suite must be a non-empty string');
  if (typeof raw.model !== 'string' || raw.model.length === 0) fail('model must be a non-empty string');
  if (typeof raw.runAt !== 'string' || raw.runAt.length === 0) fail('runAt must be a non-empty string');
  if (!Array.isArray(raw.results)) fail('results must be an array');
  raw.results.forEach((result, index) => {
    const at = `results[${index}]`;
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      fail(`${at} must be an object`);
    }
    if (typeof result.taskId !== 'string' || result.taskId.length === 0) {
      fail(`${at}.taskId must be a non-empty string`);
    }
    if (typeof result.ok !== 'boolean') fail(`${at}.ok must be a boolean`);
    if (!Number.isFinite(result.durationMs) || result.durationMs < 0) {
      fail(`${at}.durationMs must be a non-negative finite number`);
    }
    if (result.usage !== undefined) {
      const usage = result.usage;
      if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) {
        fail(`${at}.usage must be an object`);
      }
      for (const key of ['inputTokens', 'outputTokens', 'costUsd']) {
        if (!Number.isFinite(usage[key]) || usage[key] < 0) {
          fail(`${at}.usage.${key} must be a non-negative finite number`);
        }
      }
    }
  });
  return raw;
}

function loadReport(path) {
  const absolute = resolve(path);
  let text;
  try {
    text = readFileSync(absolute, 'utf8');
  } catch (error) {
    throw new BenchError(`cannot read report ${absolute}: ${error.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new BenchError(`report ${absolute} is not valid JSON: ${error.message}`);
  }
  return validateReport(raw, absolute);
}

/**
 * Derives the scorecard from `results` only: a report's declared totals are
 * not trusted over the individual task outcomes.
 */
function summarizeReport(report) {
  const results = report.results;
  const total = results.length;
  const passed = results.filter((result) => result.ok).length;
  const durations = results.map((result) => result.durationMs);
  const durationTotal = durations.reduce((sum, value) => sum + value, 0);
  let totalCostUsd = 0;
  for (const result of results) {
    if (result.usage) totalCostUsd += result.usage.costUsd;
  }
  return {
    suite: report.suite,
    model: report.model,
    runAt: report.runAt,
    total,
    passed,
    failed: total - passed,
    passRate: wilsonInterval(passed, total),
    durationMs: {
      total: durationTotal,
      mean: total === 0 ? 0 : durationTotal / total,
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
    },
    totalCostUsd,
    failedTaskIds: results.filter((result) => !result.ok).map((result) => result.taskId),
  };
}

function formatMs(ms) {
  const rounded = Math.round(ms * 10) / 10;
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)} ms`;
}

function renderScorecard(scorecard) {
  const pct = (value) => `${(value * 100).toFixed(1)}%`;
  const failed = scorecard.failedTaskIds.length === 0 ? '(none)' : scorecard.failedTaskIds.join(', ');
  return [
    'Capability bench',
    '----------------',
    `suite:  ${scorecard.suite}`,
    `model:  ${scorecard.model}`,
    `runAt:  ${scorecard.runAt}`,
    `tasks:  ${scorecard.total} total, ${scorecard.passed} passed, ${scorecard.failed} failed`,
    `rate:   ${pct(scorecard.passRate.rate)} (Wilson 95%: ${pct(scorecard.passRate.low)} - ${pct(scorecard.passRate.high)})`,
    `time:   p50 ${formatMs(scorecard.durationMs.p50)}, p95 ${formatMs(scorecard.durationMs.p95)}, mean ${formatMs(scorecard.durationMs.mean)}, total ${formatMs(scorecard.durationMs.total)}`,
    `cost:   $${scorecard.totalCostUsd.toFixed(4)}`,
    `failed: ${failed}`,
    '',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { report: undefined, out: undefined, json: false, selfTest: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--report') {
      opts.report = argv[++index];
      if (!opts.report) throw new BenchError('--report requires a path');
    } else if (arg === '--out') {
      opts.out = argv[++index];
      if (!opts.out) throw new BenchError('--out requires a path');
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--self-test') {
      opts.selfTest = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new BenchError(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

const FIXTURE_REPORT = {
  suite: 'fixture-suite',
  model: 'fixture-model',
  runAt: '2026-12-15T00:00:00.000Z',
  total: 5,
  passed: 3,
  failed: 2,
  durationMs: 150,
  results: [
    {
      taskId: 'task-a',
      ok: true,
      reason: 'pass',
      durationMs: 10,
      usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.5 },
    },
    {
      taskId: 'task-b',
      ok: false,
      reason: 'fail',
      durationMs: 20,
      usage: { inputTokens: 200, outputTokens: 20, costUsd: 0.25 },
    },
    { taskId: 'task-c', ok: true, reason: 'pass', durationMs: 30 },
    {
      taskId: 'task-d',
      ok: false,
      reason: 'fail',
      durationMs: 40,
      usage: { inputTokens: 300, outputTokens: 30, costUsd: 0.125 },
    },
    {
      taskId: 'task-e',
      ok: true,
      reason: 'pass',
      durationMs: 50,
      usage: { inputTokens: 400, outputTokens: 40, costUsd: 0 },
    },
  ],
};

function selfTest() {
  let checks = 0;
  const eq = (actual, expected, label) => {
    assert.deepEqual(actual, expected, label);
    checks += 1;
  };
  const closeTo = (actual, expected, epsilon, label) => {
    assert.ok(
      Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
      `${label}: expected ${expected} +/- ${epsilon}, got ${actual}`,
    );
    checks += 1;
  };
  const ok = (condition, label) => {
    assert.ok(condition, label);
    checks += 1;
  };
  const contains = (haystack, needle, label) => {
    assert.ok(haystack.includes(needle), `${label}: expected to contain ${JSON.stringify(needle)}`);
    checks += 1;
  };
  const throws = (fn, pattern, label) => {
    assert.throws(fn, pattern, label);
    checks += 1;
  };

  // Wilson interval: same numbers as src/eval/stats.ts.
  const wilson = wilsonInterval(3, 5);
  eq(wilson.rate, 0.6, 'wilson 3/5 rate');
  closeTo(wilson.low, 0.2307242812760128, 1e-12, 'wilson 3/5 low');
  closeTo(wilson.high, 0.882379225767352, 1e-12, 'wilson 3/5 high');
  eq(wilsonInterval(0, 0), { rate: 0, low: 0, high: 0 }, 'wilson empty sample is all zeros');
  eq(wilsonInterval(7, 5).rate, 1, 'wilson clamps successes to total');
  eq(wilsonInterval(2, 2).high, 1, 'wilson upper bound is capped at 1');
  ok(wilsonInterval(2, 2).low >= 0 && wilsonInterval(2, 2).low < 1, 'wilson lower bound stays inside [0, 1)');

  // Percentile: linear interpolation, no mutation, empty is 0.
  const values = [50, 10, 40, 20, 30];
  eq(percentile(values, 0.5), 30, 'percentile median of unsorted input');
  eq(values, [50, 10, 40, 20, 30], 'percentile does not mutate its input');
  eq(percentile([], 0.5), 0, 'percentile of an empty list is 0');
  closeTo(percentile([10, 20, 30, 40, 50], 0.95), 48, 1e-9, 'percentile p95 interpolates');
  eq(percentile([10, 20], 5), 20, 'percentile clamps p to 1');

  // Scorecard over the inline fixture.
  eq(validateReport(FIXTURE_REPORT, 'fixture'), FIXTURE_REPORT, 'fixture validates');
  const score = summarizeReport(FIXTURE_REPORT);
  eq(
    Object.keys(score),
    ['suite', 'model', 'runAt', 'total', 'passed', 'failed', 'passRate', 'durationMs', 'totalCostUsd', 'failedTaskIds'],
    'scorecard exposes the documented fields',
  );
  eq(score.suite, 'fixture-suite', 'scorecard keeps suite');
  eq(score.model, 'fixture-model', 'scorecard keeps model');
  eq(score.runAt, '2026-12-15T00:00:00.000Z', 'scorecard keeps runAt');
  eq(score.total, 5, 'fixture total');
  eq(score.passed, 3, 'fixture passed');
  eq(score.failed, 2, 'fixture failed');
  eq(score.passRate, wilson, 'fixture pass rate is the Wilson interval');
  eq(score.durationMs.p50, 30, 'fixture p50 duration');
  closeTo(score.durationMs.p95, 48, 1e-9, 'fixture p95 duration');
  eq(score.durationMs.mean, 30, 'fixture mean duration');
  eq(score.durationMs.total, 150, 'fixture total duration');
  eq(score.totalCostUsd, 0.875, 'fixture total cost sums result usage');
  eq(score.failedTaskIds, ['task-b', 'task-d'], 'fixture failed task ids in report order');

  // Declared totals are not trusted over the individual results.
  const misdeclared = summarizeReport({ ...FIXTURE_REPORT, total: 99, passed: 99, failed: 99 });
  eq(misdeclared.total, 5, 'derived total ignores declared total');
  eq(misdeclared.passed, 3, 'derived passed ignores declared passed');
  eq(misdeclared.failed, 2, 'derived failed ignores declared failed');

  // Empty report behaves like an empty sample.
  const empty = summarizeReport({ suite: 'empty', model: 'm', runAt: 'r', results: [] });
  eq(empty.total, 0, 'empty report total');
  eq(empty.passRate, { rate: 0, low: 0, high: 0 }, 'empty report Wilson is all zeros');
  eq(empty.durationMs, { total: 0, mean: 0, p50: 0, p95: 0 }, 'empty report durations are zero');
  eq(empty.totalCostUsd, 0, 'empty report cost is zero');
  eq(empty.failedTaskIds, [], 'empty report has no failed tasks');

  // Machine-readable output is plain JSON data.
  eq(JSON.parse(JSON.stringify(score)), score, 'scorecard survives a JSON round-trip');

  // Text rendering is deterministic and reports the computed numbers.
  const text = renderScorecard(score);
  eq(renderScorecard(score), text, 'text scorecard is deterministic');
  contains(text, 'rate:   60.0% (Wilson 95%: 23.1% - 88.2%)', 'text scorecard shows the Wilson interval');
  contains(text, 'time:   p50 30 ms, p95 48 ms, mean 30 ms, total 150 ms', 'text scorecard shows durations');
  contains(text, 'cost:   $0.8750', 'text scorecard shows total cost');
  contains(text, 'failed: task-b, task-d', 'text scorecard lists failed tasks');
  contains(renderScorecard(empty), 'failed: (none)', 'text scorecard marks no failures');

  // Validation and argument errors are named, not silent.
  throws(() => validateReport({}, 'fixture'), /suite must be a non-empty string/, 'missing suite is rejected');
  throws(
    () => validateReport({ suite: 's', model: 'm', runAt: 'r', results: [{ taskId: 't', ok: true, durationMs: -1 }] }, 'fixture'),
    /results\[0\]\.durationMs/,
    'negative duration is rejected',
  );
  throws(
    () =>
      validateReport(
        { suite: 's', model: 'm', runAt: 'r', results: [{ taskId: 't', ok: false, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1, costUsd: -0.5 } }] },
        'fixture',
      ),
    /results\[0\]\.usage\.costUsd/,
    'negative cost is rejected',
  );
  eq(parseArgs(['--report', 'r.json', '--out', 'o.json', '--json']), { report: 'r.json', out: 'o.json', json: true, selfTest: false, help: false }, 'parses report/out/json');
  throws(() => parseArgs(['--nope']), /unknown argument/, 'unknown argument is rejected');
  throws(() => parseArgs(['--report']), /--report requires a path/, 'missing report path is rejected');

  process.stdout.write(`capability-bench self-test passed (${checks} assertions)\n`);
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.selfTest) {
    selfTest();
    return 0;
  }
  if (!opts.report) throw new BenchError('--report <path> is required (or use --self-test)');
  const scorecard = summarizeReport(loadReport(opts.report));
  const json = `${JSON.stringify(scorecard, null, 2)}\n`;
  if (opts.out) {
    const outPath = resolve(opts.out);
    try {
      writeFileSync(outPath, json);
    } catch (error) {
      throw new BenchError(`cannot write ${outPath}: ${error.message}`);
    }
  }
  process.stdout.write(opts.json ? json : renderScorecard(scorecard));
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (error instanceof BenchError) {
    process.stderr.write(`capability-bench: ${error.message}\n`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}

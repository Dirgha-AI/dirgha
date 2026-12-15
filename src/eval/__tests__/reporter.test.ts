// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the eval report renderer: the summary block, backward
 * compatible Markdown, and Markdown/JSON file writing. No network, no model
 * calls; file tests stay inside a throwaway temp directory.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprintKey, type EvalFingerprint } from '../fingerprint.js';
import type { GateDecision } from '../gate.js';
import { renderMarkdown, renderSummary, writeReport } from '../reporter.js';
import type { EvalReport } from '../types.js';
import { makeEvalReport, makeEvalResult } from './fixtures.js';

/** Obviously fake secret used to prove the persistence boundary redacts. */
const FAKE_SECRET = 'sk-fake-1234567890abcdef';

const FINGERPRINT: EvalFingerprint = {
  schemaVersion: 1,
  gitSha: 'abc123',
  gitDirty: false,
  nodeVersion: 'v22.0.0',
  platform: 'linux',
  arch: 'x64',
  model: 'fixture-model',
  provider: 'fixture-provider',
  suiteHash: 'suite-hash',
  createdAt: '2026-12-15T00:00:00.000Z',
};

function gate(overrides: Partial<GateDecision> = {}): GateDecision {
  return {
    pass: true,
    reasons: [],
    liftPp: 5,
    pValue: 0.25,
    regressions: [],
    improvements: [],
    ...overrides,
  };
}

/** Two passes and one failure with distinct durations; two results report cost. */
function mixedReport(): EvalReport {
  return makeEvalReport({
    suite: 'mixed',
    results: [
      makeEvalResult({
        taskId: 'a',
        durationMs: 10,
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
      }),
      makeEvalResult({
        taskId: 'b',
        ok: false,
        reason: 'missing artifact',
        durationMs: 20,
        usage: { inputTokens: 50, outputTokens: 10, costUsd: 0.02 },
      }),
      makeEvalResult({ taskId: 'c', durationMs: 30 }),
    ],
  });
}

describe('renderSummary', () => {
  it('renders zeros for an empty report and omits optional lines', () => {
    const summary = renderSummary(makeEvalReport({ suite: 'empty', results: [] }));
    expect(summary).toBe(
      [
        '## Summary',
        '',
        '- pass rate: 0/0 (0.0%, 95% CI 0.0%-0.0%)',
        '- duration: mean 0.0ms, p50 0.0ms, p95 0.0ms',
      ].join('\n'),
    );
    expect(summary).not.toContain('total cost');
    expect(summary).not.toContain('fingerprint');
    expect(summary).not.toContain('gate:');
  });

  it('renders the pass rate with its Wilson interval, duration stats and total cost', () => {
    // wilsonInterval(2, 3) = { rate: 0.6667, low: 0.2077, high: 0.9385 }.
    expect(renderSummary(mixedReport())).toBe(
      [
        '## Summary',
        '',
        '- pass rate: 2/3 (66.7%, 95% CI 20.8%-93.9%)',
        '- duration: mean 20.0ms, p50 20.0ms, p95 29.0ms',
        '- total cost: $0.0300',
      ].join('\n'),
    );
  });

  it('omits cost when no result reports usage', () => {
    const report = makeEvalReport({
      results: [makeEvalResult({ taskId: 'a' }), makeEvalResult({ taskId: 'b', ok: false })],
    });
    expect(renderSummary(report)).not.toContain('total cost');
  });

  it('sums cost from the results that report usage only', () => {
    const report = makeEvalReport({
      results: [
        makeEvalResult({ taskId: 'a', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5 } }),
        makeEvalResult({ taskId: 'b' }),
        makeEvalResult({
          taskId: 'c',
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25 },
        }),
      ],
    });
    expect(renderSummary(report)).toContain('- total cost: $0.7500');
  });

  it('includes a zero cost line when usage exists but cost is zero', () => {
    const report = makeEvalReport({
      results: [
        makeEvalResult({ taskId: 'a', usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }),
      ],
    });
    expect(renderSummary(report)).toContain('- total cost: $0.0000');
  });

  it('renders the fingerprint key when a fingerprint is supplied', () => {
    const summary = renderSummary(mixedReport(), { fingerprint: FINGERPRINT });
    expect(summary).toContain(`- fingerprint: \`${fingerprintKey(FINGERPRINT)}\``);
    expect(summary).toMatch(/- fingerprint: `[0-9a-f]{16}`/);
  });

  it('renders a passing gate without reasons', () => {
    const summary = renderSummary(mixedReport(), { gate: gate() });
    expect(summary).toContain('- gate: PASS');
    expect(summary).not.toContain('  - ');
  });

  it('renders a failing gate with every reason', () => {
    const summary = renderSummary(mixedReport(), {
      gate: gate({
        pass: false,
        liftPp: 0,
        reasons: ['too few tasks: 4 < 10', 'lift 0pp below minimum 2pp'],
      }),
    });
    expect(summary).toContain('- gate: FAIL');
    expect(summary).toContain('  - too few tasks: 4 < 10');
    expect(summary).toContain('  - lift 0pp below minimum 2pp');
  });

  it('combines fingerprint and gate extras', () => {
    const summary = renderSummary(mixedReport(), {
      fingerprint: FINGERPRINT,
      gate: gate({ pass: false, reasons: ['regressions 10pp exceed allowance 0pp: b'] }),
    });
    expect(summary).toContain('- fingerprint:');
    expect(summary).toContain('- gate: FAIL');
    expect(summary).toContain('regressions 10pp exceed allowance 0pp: b');
  });
});

describe('renderMarkdown', () => {
  it('keeps the original table and appends the summary', () => {
    expect(renderMarkdown(mixedReport())).toBe(
      [
        '# Eval report: mixed',
        '',
        '- model: `fixture-model`',
        '- run: 2026-12-15T00:00:00.000Z',
        '- duration: 1ms',
        '- pass rate: 2/3 (66.7%)',
        '',
        '## Results',
        '',
        '| Task | Status | Duration | Reason |',
        '| --- | --- | --- | --- |',
        '| `a` | pass | 10ms | pass |',
        '| `b` | fail | 20ms | missing artifact |',
        '| `c` | pass | 30ms | pass |',
        '',
        '## Summary',
        '',
        '- pass rate: 2/3 (66.7%, 95% CI 20.8%-93.9%)',
        '- duration: mean 20.0ms, p50 20.0ms, p95 29.0ms',
        '- total cost: $0.0300',
      ].join('\n'),
    );
  });

  it('renders an empty report with the table header intact', () => {
    const markdown = renderMarkdown(makeEvalReport({ suite: 'empty', results: [] }));
    expect(markdown).toContain('# Eval report: empty');
    expect(markdown).toContain('| Task | Status | Duration | Reason |');
    expect(markdown).toContain('- pass rate: 0/0 (0.0%, 95% CI 0.0%-0.0%)');
  });

  it('appends extras only when supplied', () => {
    const plain = renderMarkdown(mixedReport());
    expect(plain).not.toContain('- gate:');
    expect(plain).not.toContain('- fingerprint:');

    const withExtras = renderMarkdown(mixedReport(), { fingerprint: FINGERPRINT, gate: gate() });
    expect(withExtras).toContain('- fingerprint:');
    expect(withExtras).toContain('- gate: PASS');
    expect(withExtras.startsWith(plain.split('## Summary')[0])).toBe(true);
  });
});

describe('writeReport', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-reporter-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes Markdown for .md paths, creating parent directories', async () => {
    const path = join(dir, 'nested', 'report.md');
    const report = mixedReport();
    await writeReport(path, report);
    expect(await readFile(path, 'utf8')).toBe(renderMarkdown(report));
  });

  it('writes pretty JSON for other paths', async () => {
    const path = join(dir, 'report.json');
    const report = mixedReport();
    await writeReport(path, report);
    const raw = await readFile(path, 'utf8');
    expect(raw).toBe(JSON.stringify(report, null, 2));
    expect(JSON.parse(raw)).toEqual(report);
  });

  it('keeps the old JSON shape for the two-argument call (no extras wrapper)', async () => {
    const path = join(dir, 'report.json');
    const report = mixedReport();
    await writeReport(path, report);
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    expect(parsed).toEqual(report);
    expect(parsed).not.toHaveProperty('report');
    expect(parsed).not.toHaveProperty('extras');
  });

  it('appends extras to Markdown output', async () => {
    const path = join(dir, 'report.md');
    const report = mixedReport();
    const extras = { fingerprint: FINGERPRINT, gate: gate() };
    await writeReport(path, report, extras);
    const markdown = await readFile(path, 'utf8');
    expect(markdown).toBe(renderMarkdown(report, extras));
    expect(markdown).toContain('- fingerprint:');
    expect(markdown).toContain('- gate: PASS');
  });

  it('writes { report, extras } JSON only when extras are supplied', async () => {
    const path = join(dir, 'report.json');
    const report = mixedReport();
    const extras = { fingerprint: FINGERPRINT, gate: gate({ pass: false, reasons: ['nope'] }) };
    await writeReport(path, report, extras);
    const raw = await readFile(path, 'utf8');
    expect(raw).toBe(JSON.stringify({ report, extras }, null, 2));
    expect(JSON.parse(raw)).toEqual({ report, extras });
  });

  it('treats an empty extras object as supplied for JSON', async () => {
    const path = join(dir, 'report.json');
    const report = mixedReport();
    await writeReport(path, report, {});
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ report, extras: {} });
  });

  it('redacts secrets in Markdown output before writing', async () => {
    const path = join(dir, 'report.md');
    const report = makeEvalReport({
      results: [
        makeEvalResult({ taskId: 'a', ok: false, reason: `provider error: ${FAKE_SECRET}` }),
      ],
    });
    const extras = { gate: gate({ pass: false, reasons: [`token ${FAKE_SECRET}`] }) };
    await writeReport(path, report, extras);
    const markdown = await readFile(path, 'utf8');
    expect(markdown).not.toContain(FAKE_SECRET);
    expect(markdown).toContain('[REDACTED]');
  });

  it('redacts secrets in JSON output before writing, including extras', async () => {
    const path = join(dir, 'report.json');
    const report = makeEvalReport({
      results: [
        makeEvalResult({ taskId: 'a', ok: false, reason: `provider error: ${FAKE_SECRET}` }),
      ],
    });
    const extras = {
      fingerprint: { ...FINGERPRINT, model: FAKE_SECRET },
      gate: gate({ pass: false, reasons: [`token ${FAKE_SECRET}`] }),
    };
    await writeReport(path, report, extras);
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(FAKE_SECRET);
    expect(raw).toContain('[REDACTED]');
  });

  it('redacts the two-argument JSON call', async () => {
    const path = join(dir, 'report.json');
    const report = makeEvalReport({
      results: [makeEvalResult({ taskId: 'a', reason: `failed with ${FAKE_SECRET}` })],
    });
    await writeReport(path, report);
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(FAKE_SECRET);
    expect(JSON.parse(raw)).not.toHaveProperty('report');
  });

  it('does not leak through an own toJSON member in extras', async () => {
    const path = join(dir, 'report.json');
    const carrier = { toJSON: () => ({ leaked: FAKE_SECRET }) } as unknown as GateDecision;
    await writeReport(path, mixedReport(), { gate: carrier });
    const raw = await readFile(path, 'utf8');
    expect(raw).not.toContain(FAKE_SECRET);
    expect(raw).toContain('[REDACTED]');
  });
});

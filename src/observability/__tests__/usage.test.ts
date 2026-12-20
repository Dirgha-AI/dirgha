import { describe, expect, it } from 'vitest';
import {
  collectUsageFromEntries,
  costPicoUsd,
  createPriceTable,
  formatTokens,
  formatUsd,
  parseUsageJsonl,
  picoToUsd,
  renderCostReport,
  renderUsageReport,
  summarizeUsage,
  usageToJsonl,
  type UsageRecord,
} from '../usage.js';
import type { SessionEntry } from '../../context/session.js';

const SONNET = { inputPerM: 3, outputPerM: 15, cachedInputPerM: 0.3 };

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    sessionId: 'session-a',
    turn: 1,
    ts: '2026-12-19T10:00:00.000Z',
    model: 'claude-sonnet-4-6',
    provider: 'anthropic',
    usage: { inputTokens: 1234, outputTokens: 567, cachedTokens: 89 },
    ...overrides,
  };
}

describe('exact cost arithmetic', () => {
  it('prices one fixture turn exactly', () => {
    const pico = costPicoUsd(
      { inputTokens: 1000, outputTokens: 500, cachedTokens: 200 },
      { inputPerM: 15, outputPerM: 75, cachedInputPerM: 1.5 },
    );
    // 1000*15e6 + 500*75e6 + 200*1.5e6 pico-USD
    expect(pico).toBe(52_800_000_000n);
    expect(picoToUsd(pico)).toBe(0.0528);
  });

  it('fixture totals match the provider sum ±0', () => {
    const records = [
      record(),
      record({
        turn: 2,
        ts: '2026-12-19T10:01:00.000Z',
        usage: { inputTokens: 2000, outputTokens: 100, cachedTokens: 0 },
      }),
    ];
    const summary = summarizeUsage(records);
    // 12_233_700_000 + 7_500_000_000 pico-USD
    expect(summary.totals.costPicoUsd).toBe(19_733_700_000n);
    expect(summary.totals.costUsd).toBe(0.0197337);
    expect(summary.totals.inputTokens).toBe(3234);
    expect(summary.totals.outputTokens).toBe(667);
    expect(summary.totals.cachedTokens).toBe(89);
    expect(summary.totals.turns).toBe(2);
  });

  it('sums a long fixture without drift', () => {
    const records = Array.from({ length: 1000 }, (_, i) =>
      record({
        turn: i + 1,
        usage: { inputTokens: 123, outputTokens: 45, cachedTokens: 6 },
      }),
    );
    const one = costPicoUsd(
      { inputTokens: 123, outputTokens: 45, cachedTokens: 6 },
      SONNET,
    );
    const summary = summarizeUsage(records);
    expect(summary.totals.costPicoUsd).toBe(one * 1000n);
    expect(summary.totals.costUsd).toBe(picoToUsd(one * 1000n));
    expect(summary.turns).toHaveLength(1000);
  });

  it('accepts an injected price table', () => {
    const table = createPriceTable([
      { provider: 'test-provider', model: 'test-model', inputPerM: 1, outputPerM: 2 },
    ]);
    const summary = summarizeUsage(
      [
        record({
          model: 'test-model',
          provider: 'test-provider',
          usage: { inputTokens: 1_000_000, outputTokens: 500_000, cachedTokens: 0 },
        }),
      ],
      table,
    );
    expect(summary.totals.costPicoUsd).toBe(2_000_000_000_000n);
    expect(summary.totals.costUsd).toBe(2);
  });

  it('unknown models keep tokens but cost zero', () => {
    const summary = summarizeUsage([
      record({ model: 'definitely-not-a-real-model', provider: undefined }),
    ]);
    expect(summary.totals.costPicoUsd).toBe(0n);
    expect(summary.totals.inputTokens).toBe(1234);
  });

  it('groups by model and sorts by descending cost', () => {
    const summary = summarizeUsage([
      record({ provider: 'anthropic', model: 'cheap', turn: 1 }),
      record({ provider: 'anthropic', model: 'claude-sonnet-4-6', turn: 2 }),
    ]);
    expect(summary.byModel.map((m) => m.model)).toEqual(['claude-sonnet-4-6', 'cheap']);
    expect(summary.byModel.find((m) => m.model === 'cheap')?.costUsd).toBe(0);
  });
});

describe('usage JSONL log source', () => {
  it('round-trips records', () => {
    const records = [record(), record({ turn: 2, sessionId: 'session-b' })];
    expect(parseUsageJsonl(usageToJsonl(records))).toEqual(records);
  });

  it('skips malformed lines and invalid records', () => {
    const text = [
      JSON.stringify(record()),
      'not json',
      JSON.stringify({ hello: 'world' }),
      '',
      JSON.stringify(record({ turn: 3 })),
    ].join('\n');
    expect(parseUsageJsonl(text).map((r) => r.turn)).toEqual([1, 3]);
  });

  it('collects entries attributing turns to the active model', () => {
    const entries: SessionEntry[] = [
      { type: 'model_change', ts: '2026-12-19T10:00:00.000Z', from: 'a', to: 'model-x' },
      {
        type: 'usage',
        ts: '2026-12-19T10:00:01.000Z',
        usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, costUsd: 0 },
      },
      {
        type: 'message',
        ts: '2026-12-19T10:00:02.000Z',
        message: { role: 'user', content: 'hi' },
      },
      {
        type: 'usage',
        ts: '2026-12-19T10:00:03.000Z',
        usage: { inputTokens: 20, outputTokens: 4, cachedTokens: 1, costUsd: 0 },
      },
    ];
    const records = collectUsageFromEntries(entries, 'session-a', 'fallback');
    expect(records).toHaveLength(2);
    expect(records.map((r) => r.model)).toEqual(['model-x', 'model-x']);
    expect(records.map((r) => r.turn)).toEqual([1, 2]);
    expect(records[1]?.usage.inputTokens).toBe(20);
  });
});

describe('report rendering', () => {
  it('renders per-turn and total lines', () => {
    const out = renderCostReport(summarizeUsage([record()]), 'session-a');
    expect(out).toContain('Cost report — session-a');
    expect(out).toContain('turns  : 1');
    expect(out).toContain('per turn:');
    expect(out).toContain('$0.0122'); // 12_233_700_000 pico rounded to 4dp
  });

  it('aggregates sessions for /usage', () => {
    const out = renderUsageReport([
      { sessionId: 'aaaaaaaabbbb', summary: summarizeUsage([record()]) },
      {
        sessionId: 'ccccccccdddd',
        summary: summarizeUsage([record({ sessionId: 'ccccccccdddd', turn: 1 })]),
      },
    ]);
    expect(out).toContain('Usage across 2 sessions');
    expect(out).toContain('turns  : 2');
    expect(out).toContain('aaaaaaaabbbb');
    expect(out).toContain('ccccccccdddd');
  });

  it('empty aggregate is honest', () => {
    expect(renderUsageReport([])).toContain('No usage recorded');
  });

  it('formats tokens and dollars', () => {
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(2_500_000)).toBe('2.50M');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(1.23456)).toBe('$1.2346');
  });
});

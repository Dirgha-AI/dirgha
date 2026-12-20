import { describe, expect, it } from 'vitest';
import {
  contextPercent,
  formatUptime,
  renderRuntimeStatus,
} from '../status.js';

describe('formatUptime', () => {
  it('formats sub-minute, minute and hour spans', () => {
    expect(formatUptime(0)).toBe('0s');
    expect(formatUptime(42_000)).toBe('42s');
    expect(formatUptime(303_000)).toBe('5m 03s');
    expect(formatUptime(3_600_000 + 11 * 60_000)).toBe('1h 11m');
    expect(formatUptime(Number.NaN)).toBe('0s');
  });
});

describe('contextPercent', () => {
  it('computes and clamps the window fill', () => {
    expect(contextPercent(25_000, 200_000)).toBe(12.5);
    expect(contextPercent(300_000, 200_000)).toBe(100);
    expect(contextPercent(undefined, 200_000)).toBeUndefined();
    expect(contextPercent(100, 0)).toBeUndefined();
  });
});

describe('renderRuntimeStatus', () => {
  it('renders model, provider, session, context % and uptime', () => {
    const out = renderRuntimeStatus({
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      sessionId: 'session-abc',
      startedAtMs: 1_000_000,
      nowMs: 1_000_000 + 65_000,
      contextTokens: 25_000,
      contextWindow: 200_000,
    });
    expect(out).toContain('Dirgha runtime status');
    expect(out).toContain('claude-sonnet-4-6');
    expect(out).toContain('anthropic');
    expect(out).toContain('session-abc');
    expect(out).toContain('12.5% (25,000 / 200,000 tokens)');
    expect(out).toContain('1m 05s');
  });

  it('prints unknown instead of a fake zero', () => {
    const out = renderRuntimeStatus({
      model: 'm',
      sessionId: 's',
    });
    expect(out).toContain('context');
    expect(out).toContain('unknown');
  });
});

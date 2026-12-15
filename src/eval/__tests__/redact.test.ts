// Licensed under the Apache License, Version 2.0.
/**
 * Tests for eval secret redaction: every default pattern, clean text that
 * must not change, custom options, and deep object redaction.
 *
 * All secrets below are obviously fake values.
 */

import { describe, expect, it } from 'vitest';
import { redactText, redactValue } from '../redact.js';

const FAKE_SK_KEY = 'sk-fake-1234567890abcdef';
const FAKE_AWS_KEY = 'AKIAFAKEFAKEFAKE1234';
const FAKE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEfakefakefakefakefake',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

describe('redactText default patterns', () => {
  it('redacts sk- style API keys', () => {
    expect(redactText(`prefix ${FAKE_SK_KEY} suffix`)).toBe('prefix [REDACTED] suffix');
  });

  it('redacts Bearer tokens but keeps the scheme', () => {
    expect(redactText('Authorization: Bearer fake.token-123')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
  });

  it('redacts AWS access key ids', () => {
    expect(redactText(`aws key ${FAKE_AWS_KEY} here`)).toBe('aws key [REDACTED] here');
  });

  it('redacts PEM private key blocks', () => {
    expect(redactText(`before\n${FAKE_PEM}\nafter`)).toBe('before\n[REDACTED]\nafter');
  });

  it('redacts KEY/TOKEN/SECRET/PASSWORD assignment values', () => {
    expect(redactText('API_KEY=fake-key-value')).toBe('API_KEY=[REDACTED]');
    expect(redactText('GITHUB_TOKEN=ghp_fake_value')).toBe('GITHUB_TOKEN=[REDACTED]');
    expect(redactText('password: hunter2-fake')).toBe('password: [REDACTED]');
    expect(redactText('clientSecret: "fake-secret"')).toBe('clientSecret: [REDACTED]');
    expect(redactText('{"apiKey": "fake-value"}')).toBe('{"apiKey": [REDACTED]}');
  });

  it('leaves clean text unchanged', () => {
    const clean = 'The quick brown fox jumps over the lazy dog.';
    expect(redactText(clean)).toBe(clean);
    const report = 'model gpt-5 answered 42 questions in 3 turns';
    expect(redactText(report)).toBe(report);
    expect(redactText('')).toBe('');
  });

  it('redacts every occurrence, not just the first', () => {
    expect(redactText('a sk-fake-aaaaaaaaaaaa b sk-fake-bbbbbbbbbbbb')).toBe(
      'a [REDACTED] b [REDACTED]',
    );
  });

  it('is idempotent', () => {
    const once = redactText('Authorization: Bearer fake-token API_KEY=abc123');
    expect(redactText(once)).toBe(once);
  });
});

describe('redactText options', () => {
  it('uses custom patterns with a global clone', () => {
    expect(redactText('call me at 555-0100', { patterns: [/\d{3}-\d{4}/] })).toBe(
      'call me at [REDACTED]',
    );
  });

  it('uses a custom replacement', () => {
    expect(redactText('API_KEY=abc123', { replacement: '<hidden>' })).toBe('API_KEY=<hidden>');
  });

  it('replaces the defaults when patterns are supplied', () => {
    expect(redactText(FAKE_SK_KEY, { patterns: [/never-matches/] })).toBe(FAKE_SK_KEY);
    expect(redactText(FAKE_SK_KEY, { patterns: [] })).toBe(FAKE_SK_KEY);
  });
});

describe('redactValue', () => {
  it('walks arrays and plain objects, redacting string leaves', () => {
    const input = {
      authorization: 'Bearer fake-token-abc',
      aws: FAKE_AWS_KEY,
      nested: { list: ['clean text', 'API_SECRET=fake-secret', 7] },
      count: 3,
      enabled: true,
      missing: null,
    };
    const output = redactValue(input) as typeof input;
    expect(output.authorization).toBe('Bearer [REDACTED]');
    expect(output.aws).toBe('[REDACTED]');
    expect(output.nested.list[0]).toBe('clean text');
    expect(output.nested.list[1]).toBe('API_SECRET=[REDACTED]');
    expect(output.nested.list[2]).toBe(7);
    expect(output.count).toBe(3);
    expect(output.enabled).toBe(true);
    expect(output.missing).toBeNull();
  });

  it('preserves primitives and non-plain objects', () => {
    const date = new Date('2026-01-01T00:00:00.000Z');
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBeNull();
    expect(redactValue(undefined)).toBeUndefined();
    expect(redactValue(date)).toBe(date);
    expect(redactValue(FAKE_SK_KEY)).toBe('[REDACTED]');
    expect(redactValue([FAKE_SK_KEY, 1, null])).toEqual(['[REDACTED]', 1, null]);
  });

  it('does not mutate the input', () => {
    const input = { key: 'API_KEY=fake' };
    redactValue(input);
    expect(input.key).toBe('API_KEY=fake');
  });

  it('keeps object keys intact', () => {
    const output = redactValue({ apiKey: 'clean', nested: { TOKEN: 'x' } }) as Record<
      string,
      unknown
    >;
    expect(Object.keys(output)).toEqual(['apiKey', 'nested']);
    expect(output.apiKey).toBe('clean');
  });

  it('returns [DEPTH_LIMIT] beyond maxDepth', () => {
    const nested = { a: { b: { c: FAKE_SK_KEY } } };
    const limited = redactValue(nested, { maxDepth: 2 }) as { a: { b: unknown } };
    expect(limited.a.b).toBe('[DEPTH_LIMIT]');
    expect(redactValue({ a: 1 }, { maxDepth: 0 })).toBe('[DEPTH_LIMIT]');
  });

  it('applies the default maxDepth of 8', () => {
    let deep: unknown = { secret: FAKE_SK_KEY };
    for (let i = 0; i < 12; i += 1) deep = { child: deep };

    const limited = JSON.stringify(redactValue(deep));
    expect(limited).toContain('[DEPTH_LIMIT]');
    expect(limited).not.toContain('sk-fake');

    const full = JSON.stringify(redactValue(deep, { maxDepth: 32 }));
    expect(full).toContain('[REDACTED]');
    expect(full).not.toContain('sk-fake');
    expect(full).not.toContain('[DEPTH_LIMIT]');
  });
});

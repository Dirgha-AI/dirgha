// Licensed under the Apache License, Version 2.0.
/**
 * Tests for eval secret redaction: every default pattern, clean text that
 * must not change, custom options, non-plain carriers and deep object
 * redaction.
 *
 * All secrets below are obviously fake values.
 */

import { describe, expect, it } from 'vitest';
import { redactText, redactValue } from '../redact.js';

const FAKE_SK_KEY = 'sk-fake-1234567890abcdef';
const FAKE_AWS_KEY = 'AKIAFAKEFAKEFAKE1234';
const FAKE_GITHUB_TOKEN = 'ghp_fakefakefakefakefakefakefake123456';
const FAKE_GITHUB_PAT = 'github_pat_fakefakefakefake_1234567890';
const FAKE_GITLAB_TOKEN = 'glpat-fakefakefake1234';
const FAKE_SLACK_TOKEN = 'xoxb-fake-fake-fake1234';
const FAKE_GOOGLE_KEY = 'AIzaFakeFakeFakeFakeFakeFakeFakeFake1';
const FAKE_STRIPE_KEY = 'sk_live_fakefakefake1234';
const FAKE_HF_TOKEN = 'hf_fakefakefakefake1234';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.fake-signature_123';
const FAKE_BASIC = 'dXNlcjpwYXNzd29yZA==';
const FAKE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEfakefakefakefakefake',
  '-----END RSA PRIVATE KEY-----',
].join('\n');
const FAKE_TRUNCATED_PEM = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'MIIEfakefakefakefakefake',
].join('\n');

describe('redactText default patterns', () => {
  it('redacts sk- style API keys', () => {
    expect(redactText(`prefix ${FAKE_SK_KEY} suffix`)).toBe('prefix [REDACTED] suffix');
  });

  it('redacts GitHub classic and fine-grained tokens', () => {
    expect(redactText(`token ${FAKE_GITHUB_TOKEN} end`)).toBe('token [REDACTED] end');
    expect(redactText(`token ${FAKE_GITHUB_PAT} end`)).toBe('token [REDACTED] end');
  });

  it('redacts GitLab tokens', () => {
    expect(redactText(`token ${FAKE_GITLAB_TOKEN} end`)).toBe('token [REDACTED] end');
  });

  it('redacts Slack tokens', () => {
    expect(redactText(`token ${FAKE_SLACK_TOKEN} end`)).toBe('token [REDACTED] end');
  });

  it('redacts Google API keys', () => {
    expect(redactText(`key ${FAKE_GOOGLE_KEY} end`)).toBe('key [REDACTED] end');
  });

  it('redacts Stripe keys', () => {
    expect(redactText(`key ${FAKE_STRIPE_KEY} end`)).toBe('key [REDACTED] end');
  });

  it('redacts Hugging Face tokens', () => {
    expect(redactText(`token ${FAKE_HF_TOKEN} end`)).toBe('token [REDACTED] end');
  });

  it('redacts JWTs', () => {
    expect(redactText(`auth ${FAKE_JWT} end`)).toBe('auth [REDACTED] end');
  });

  it('redacts Bearer tokens but keeps the scheme', () => {
    expect(redactText('Authorization: Bearer fake.token-123')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
  });

  it('redacts Basic auth credentials but keeps the scheme', () => {
    expect(redactText(`Authorization: Basic ${FAKE_BASIC}`)).toBe(
      'Authorization: Basic [REDACTED]',
    );
  });

  it('redacts credentials embedded in URLs', () => {
    expect(redactText('clone https://user:supersecret@example.com/repo now')).toBe(
      'clone https://[REDACTED]@example.com/repo now',
    );
  });

  it('redacts AWS access key ids', () => {
    expect(redactText(`aws key ${FAKE_AWS_KEY} here`)).toBe('aws key [REDACTED] here');
  });

  it('redacts PEM private key blocks', () => {
    expect(redactText(`before\n${FAKE_PEM}\nafter`)).toBe('before\n[REDACTED]\nafter');
  });

  it('redacts every PEM block in a text', () => {
    expect(redactText(`${FAKE_PEM}\nmiddle\n${FAKE_PEM}`)).toBe('[REDACTED]\nmiddle\n[REDACTED]');
  });

  it('redacts a truncated PEM block to the end of the text', () => {
    expect(redactText(`before\n${FAKE_TRUNCATED_PEM}`)).toBe('before\n[REDACTED]');
  });

  it('redacts a large truncated PEM block without quadratic blowup', () => {
    const huge = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(1_000_000)}`;
    const started = performance.now();
    const output = redactText(huge);
    const elapsed = performance.now() - started;
    expect(output).toBe('[REDACTED]');
    expect(elapsed).toBeLessThan(1_000);
  });

  it('redacts KEY/TOKEN/SECRET/PASSWORD assignment values', () => {
    expect(redactText('API_KEY=fake-key-value')).toBe('API_KEY=[REDACTED]');
    expect(redactText('GITHUB_TOKEN=ghp_fake_value')).toBe('GITHUB_TOKEN=[REDACTED]');
    expect(redactText('password: hunter2-fake')).toBe('password: [REDACTED]');
    expect(redactText('clientSecret: "fake-secret"')).toBe('clientSecret: [REDACTED]');
    expect(redactText('{"apiKey": "fake-value"}')).toBe('{"apiKey": [REDACTED]}');
  });

  it('redacts Cookie and Set-Cookie header values but keeps the header name', () => {
    expect(redactText('Cookie: session=fake-session; theme=dark')).toBe('Cookie: [REDACTED]');
    expect(redactText('Set-Cookie: id=fake-id; Path=/; HttpOnly')).toBe('Set-Cookie: [REDACTED]');
    expect(redactText('COOKIE: a=fake')).toBe('COOKIE: [REDACTED]');
    expect(redactText('set-cookie: a=fake')).toBe('set-cookie: [REDACTED]');
  });

  it('redacts every cookie header line', () => {
    expect(redactText('Set-Cookie: a=fake\r\nCookie: b=fake')).toBe(
      'Set-Cookie: [REDACTED]\r\nCookie: [REDACTED]',
    );
  });

  it('redacts quoted JSON cookie fields', () => {
    expect(redactText('{"Cookie": "session=fake"}')).toBe('{"Cookie": [REDACTED]}');
    expect(redactText(`{"Set-Cookie": "id=fake"}`)).toBe('{"Set-Cookie": [REDACTED]}');
  });

  it('does not redact word-shaped false positives', () => {
    expect(redactText('monkey: banana')).toBe('monkey: banana');
    expect(redactText('donkey: kong')).toBe('donkey: kong');
    expect(redactText('keyboard: qwerty')).toBe('keyboard: qwerty');
    expect(redactText('tokenizer: gpt2')).toBe('tokenizer: gpt2');
    expect(redactText('secretary: fake')).toBe('secretary: fake');
  });

  it('still redacts real KEY/TOKEN assignment names', () => {
    expect(redactText('MY_KEY=fake')).toBe('MY_KEY=[REDACTED]');
    expect(redactText('ACCESS_TOKEN=fake')).toBe('ACCESS_TOKEN=[REDACTED]');
    expect(redactText('accessToken=fake')).toBe('accessToken=[REDACTED]');
    expect(redactText('x-api-key: fake')).toBe('x-api-key: [REDACTED]');
    expect(redactText('SECRET_KEY=fake')).toBe('SECRET_KEY=[REDACTED]');
    expect(redactText('api_key: fake')).toBe('api_key: [REDACTED]');
  });

  it('leaves clean text unchanged', () => {
    const clean = 'The quick brown fox jumps over the lazy dog.';
    expect(redactText(clean)).toBe(clean);
    const report = 'model gpt-5 answered 42 questions in 3 turns';
    expect(redactText(report)).toBe(report);
    expect(redactText('')).toBe('');
  });

  it('leaves benign look-alikes unchanged', () => {
    expect(redactText('Basic usage of the API')).toBe('Basic usage of the API');
    expect(redactText('see https://example.com/path for details')).toBe(
      'see https://example.com/path for details',
    );
    expect(redactText('the eyJ prefix alone is not a token')).toBe(
      'the eyJ prefix alone is not a token',
    );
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
    expect(redactText(FAKE_PEM, { patterns: [] })).toBe(FAKE_PEM);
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

  it('redacts cookie headers in nested string leaves', () => {
    expect(redactValue({ headers: ['Cookie: session=fake', 'clean'] })).toEqual({
      headers: ['Cookie: [REDACTED]', 'clean'],
    });
  });

  it('preserves primitives and Dates', () => {
    const date = new Date('2026-01-01T00:00:00.000Z');
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBeNull();
    expect(redactValue(undefined)).toBeUndefined();
    expect(redactValue(date)).toBe(date);
    expect(redactValue(FAKE_SK_KEY)).toBe('[REDACTED]');
    expect(redactValue([FAKE_SK_KEY, 1, null])).toEqual(['[REDACTED]', 1, null]);
  });

  it('redacts Error messages, stacks, causes and own properties', () => {
    const error = new Error(`request failed with ${FAKE_SK_KEY}`);
    error.stack = `Error: ${FAKE_AWS_KEY}\n    at fake`;
    error.cause = new Error(`cause ${FAKE_GITHUB_TOKEN}`);
    Object.assign(error, { apiKey: FAKE_SK_KEY });

    const output = redactValue(error) as Record<string, unknown>;
    expect(output.name).toBe('Error');
    expect(output.message).toBe('request failed with [REDACTED]');
    expect(output.stack).toBe('Error: [REDACTED]\n    at fake');
    expect((output.cause as Record<string, unknown>).message).toBe('cause [REDACTED]');
    expect(output.apiKey).toBe('[REDACTED]');

    const json = JSON.stringify(output);
    expect(json).not.toContain('sk-fake');
    expect(json).not.toContain('AKIAFAKE');
    expect(json).not.toContain('ghp_fake');
  });

  it('redacts Buffer and TypedArray bytes as text', () => {
    expect(redactValue(Buffer.from('API_KEY=supersecret-fake'))).toBe('API_KEY=[REDACTED]');
    expect(redactValue(new TextEncoder().encode(`token ${FAKE_GITHUB_TOKEN}`))).toBe(
      'token [REDACTED]',
    );
  });

  it('walks Map and Set entries', () => {
    const map = new Map<string, unknown>([
      ['token', FAKE_SK_KEY],
      ['clean', 'hello'],
    ]);
    expect(redactValue(map)).toEqual([
      ['token', '[REDACTED]'],
      ['clean', 'hello'],
    ]);
    expect(redactValue(new Set([FAKE_AWS_KEY, 'clean']))).toEqual(['[REDACTED]', 'clean']);
  });

  it('walks class instances through their own enumerable properties', () => {
    class Carrier {
      readonly secret = FAKE_SK_KEY;
      readonly label = 'clean';
    }
    expect(redactValue(new Carrier())).toEqual({ secret: '[REDACTED]', label: 'clean' });
  });

  it('drops an own toJSON member and redacts what it would serialize', () => {
    const carrier = {
      label: 'clean',
      toJSON() {
        return { leaked: FAKE_SK_KEY };
      },
    };
    const output = redactValue(carrier);
    expect(output).toEqual({ leaked: '[REDACTED]' });
    expect(output).not.toHaveProperty('toJSON');
    expect(JSON.stringify(output)).not.toContain(FAKE_SK_KEY);
  });

  it('redacts a toJSON result that is a bare string', () => {
    const carrier = { toJSON: () => `leaked ${FAKE_AWS_KEY}` };
    expect(redactValue(carrier)).toBe('leaked [REDACTED]');
  });

  it('redacts own toJSON members nested in objects and arrays', () => {
    const input = {
      step: { toolInput: { toJSON: () => ({ token: FAKE_SK_KEY }) } },
      list: [Object.assign([], { toJSON: () => FAKE_GITHUB_TOKEN })],
    };
    const json = JSON.stringify(redactValue(input));
    expect(json).not.toContain(FAKE_SK_KEY);
    expect(json).not.toContain(FAKE_GITHUB_TOKEN);
    expect(json).toContain('[REDACTED]');
  });

  it('does not invoke a prototype toJSON', () => {
    class PrototypeCarrier {
      readonly secret = FAKE_SK_KEY;
      toJSON() {
        return { data: 'harmless' };
      }
    }
    expect(redactValue(new PrototypeCarrier())).toEqual({ secret: '[REDACTED]' });
  });

  it('falls back to own properties when toJSON cannot serialize', () => {
    const unrepresentable = {
      secret: FAKE_SK_KEY,
      toJSON: () => 1n,
    };
    expect(redactValue(unrepresentable)).toEqual({ secret: '[REDACTED]' });
  });

  it('returns undefined when toJSON serializes to nothing', () => {
    expect(redactValue({ toJSON: () => undefined })).toBeUndefined();
  });

  it('drops __proto__/constructor/prototype keys instead of copying them', () => {
    const input = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":true},"prototype":"x","safe":"ok"}',
    ) as Record<string, unknown>;
    const output = redactValue(input) as Record<string, unknown>;

    expect(Object.prototype.hasOwnProperty.call(output, '__proto__')).toBe(false);
    expect(output.polluted).toBeUndefined();
    expect(Object.keys(output)).toEqual(['safe']);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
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

  it('redacts secrets nested through mixed containers', () => {
    const input = {
      steps: [
        { content: `a ${FAKE_SK_KEY}` },
        {
          toolInput: {
            nested: [new Map([['k', FAKE_AWS_KEY]]), Buffer.from(`Bearer ${FAKE_JWT}`)],
          },
        },
        { error: new Error(FAKE_GITHUB_TOKEN), gitlab: FAKE_GITLAB_TOKEN },
        { slack: FAKE_SLACK_TOKEN, google: FAKE_GOOGLE_KEY, stripe: FAKE_STRIPE_KEY },
        { hf: FAKE_HF_TOKEN, pem: FAKE_PEM },
      ],
    };
    const json = JSON.stringify(redactValue(input));
    for (const secret of [
      FAKE_SK_KEY,
      FAKE_AWS_KEY,
      FAKE_JWT,
      FAKE_GITHUB_TOKEN,
      FAKE_GITLAB_TOKEN,
      FAKE_SLACK_TOKEN,
      FAKE_GOOGLE_KEY,
      FAKE_STRIPE_KEY,
      FAKE_HF_TOKEN,
      'MIIEfake',
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain('[REDACTED]');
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

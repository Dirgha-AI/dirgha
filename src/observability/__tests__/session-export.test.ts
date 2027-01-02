import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  exportSessionHtml,
  exportSessionJsonl,
  importSessionJsonl,
  redactSecrets,
  redactValue,
} from '../session-export.js';
import type { SessionEntry } from '../../context/session.js';

function fixture(): SessionEntry[] {
  return [
    { type: 'title', ts: '2026-12-19T10:00:00.000Z', title: 'Fix the parser' },
    {
      type: 'message',
      ts: '2026-12-19T10:00:01.000Z',
      message: { role: 'user', content: 'please fix the parser' },
    },
    {
      type: 'usage',
      ts: '2026-12-19T10:00:02.000Z',
      usage: { inputTokens: 120, outputTokens: 30, cachedTokens: 10, costUsd: 0.0009 },
    },
    { type: 'model_change', ts: '2026-12-19T10:00:03.000Z', from: 'a', to: 'b' },
    {
      type: 'system',
      ts: '2026-12-19T10:00:04.000Z',
      event: 'compaction',
      data: { kept: 3 },
    },
  ];
}

describe('JSONL export / reimport', () => {
  it('round-trips records losslessly when redaction is off', () => {
    const entries = fixture();
    const exported = exportSessionJsonl(entries, { redact: false });
    expect(importSessionJsonl(exported)).toEqual(entries);
  });

  it('round-trips a secret-free session losslessly with default redaction', () => {
    const entries = fixture();
    expect(importSessionJsonl(exportSessionJsonl(entries))).toEqual(entries);
  });

  it('writes one record per line and preserves order', () => {
    const lines = exportSessionJsonl(fixture(), { redact: false }).trim().split('\n');
    expect(lines).toHaveLength(5);
    expect(JSON.parse(lines[0]!).type).toBe('title');
    expect(JSON.parse(lines[4]!).type).toBe('system');
  });

  it('redacts secrets in exported content by default', () => {
    const entries: SessionEntry[] = [
      {
        type: 'message',
        ts: '2026-12-19T10:00:00.000Z',
        message: {
          role: 'user',
          content:
            'use sk-abcdefghijklmnopqrstuvwx and AKIAIOSFODNN7EXAMPLE with Authorization: Bearer abcdefghijklmnopqrst',
        },
      },
    ];
    const exported = exportSessionJsonl(entries);
    expect(exported).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(exported).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(exported).not.toContain('abcdefghijklmnopqrst');
    expect(exported).toContain('[REDACTED]');
    // Structure survives, only the values changed.
    expect(importSessionJsonl(exported)[0]?.type).toBe('message');
  });

  it('throws on a corrupt archive instead of importing half of it', () => {
    expect(() => importSessionJsonl('{"type":"title","ts":"x"}\nnot-json\n')).toThrow(
      /invalid JSONL at line 2/,
    );
  });

  it('skips records that are not session entries', () => {
    expect(importSessionJsonl('{"hello":"world"}\n\n')).toEqual([]);
  });
});

describe('redaction', () => {
  it('scrubs common credential shapes', () => {
    const cases: Array<[string, string]> = [
      ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
      ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
      ['xoxb-1234567890-abcdefghij', 'xoxb-1234567890-abcdefghij'],
      ['AIzaSyA1234567890abcdefghijklmnopqrstuv', 'AIzaSyA1234567890abcdefghijklmnopqrstuv'],
      ['password=hunter2hunter2', 'hunter2hunter2'],
      ['api_key: "supersecretvalue"', 'supersecretvalue'],
    ];
    for (const [input, secret] of cases) {
      const out = redactSecrets(input);
      expect(out).not.toContain(secret);
      expect(out).toContain('[REDACTED]');
    }
  });

  it('drops values under secret-looking object keys', () => {
    const out = redactValue({
      apiKey: 'opaque-value',
      nested: { refresh_token: 'opaque-token', note: 'keep me' },
      list: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    }) as Record<string, any>;
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.nested.refresh_token).toBe('[REDACTED]');
    expect(out.nested.note).toBe('keep me');
    expect(out.list[0]).toBe('[REDACTED]');
  });

  it('leaves ordinary text alone', () => {
    expect(redactSecrets('the token budget is 4000')).toBe('the token budget is 4000');
  });
});

describe('HTML export', () => {
  it('renders escaped, redacted content', () => {
    const entries: SessionEntry[] = [
      {
        type: 'message',
        ts: '2026-12-19T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: '<script>alert(1)</script> sk-abcdefghijklmnopqrstuvwx',
        },
      },
      {
        type: 'usage',
        ts: '2026-12-19T10:00:01.000Z',
        usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 0, costUsd: 0 },
      },
    ];
    const html = exportSessionHtml(entries, {
      sessionId: 'session-1',
      model: 'claude-sonnet-4-6',
      exportedAt: '2026-12-19T10:00:02.000Z',
    });
    expect(html).toContain('Dirgha Session Export');
    expect(html).toContain('session-1');
    expect(html).toContain('claude-sonnet-4-6');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(html).toContain('in=5 out=2');
  });
});

describe('F-4/F-5 export redaction', () => {
  const opaqueSecret = 'DUMMYawssecretkey1234567890abcdefXXXX';
  const homePath = join(homedir(), 'notes', 'todo.txt');

  function transcript(): SessionEntry[] {
    return [
      {
        type: 'message',
        ts: '2026-12-19T10:00:00.000Z',
        message: {
          role: 'user',
          content: `AWS secret ${opaqueSecret} saved to ${homePath}`,
        },
      },
      {
        type: 'title',
        ts: '2026-12-19T10:00:01.000Z',
        title: `notes at ${homePath}`,
      },
    ];
  }

  it('F-4: scrubs an unlabelled high-entropy secret from every export format', () => {
    const entries = transcript();
    const jsonl = exportSessionJsonl(entries);
    const html = exportSessionHtml(entries, { sessionId: 's-1' });
    const json = JSON.stringify(redactValue({ entries, messages: [] }));
    for (const exportText of [jsonl, html, json]) {
      expect(exportText).not.toContain(opaqueSecret);
      expect(exportText).toContain('[REDACTED]');
    }
  });

  it('F-4: keeps ordinary identifiers and short tokens intact', () => {
    expect(redactSecrets('sha256:abc')).toBe('sha256:abc');
    const uuid = '3f9c4d2e-7a1b-4c6d-9e8f-0a1b2c3d4e5f';
    const exported = exportSessionJsonl([
      {
        type: 'message',
        ts: '2026-12-19T10:00:00.000Z',
        message: { role: 'user', content: `session ${uuid} ok` },
      },
    ]);
    expect(exported).toContain(uuid);
  });

  it('F-5: replaces the absolute home directory with a tilde in every export format', () => {
    const entries = transcript();
    const jsonl = exportSessionJsonl(entries);
    const html = exportSessionHtml(entries, { sessionId: 's-1' });
    const json = JSON.stringify(redactValue({ entries, messages: [] }));
    for (const exportText of [jsonl, html, json]) {
      expect(exportText).not.toContain(homedir());
      expect(exportText).toContain('~/notes/todo.txt');
    }
  });
});

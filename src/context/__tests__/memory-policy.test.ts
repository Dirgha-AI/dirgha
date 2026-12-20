// Licensed under the Apache License, Version 2.0.

/**
 * Memory policy tests: writes are opt-in by default, opt-in can come from
 * config or environment, and secrets/PII are redacted before hitting disk
 * unless redaction is explicitly disabled.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeyedMemoryStore, createMemoryStore } from '../memory.js';
import {
  DEFAULT_MEMORY_POLICY,
  MemoryWriteBlockedError,
  redactMemoryText,
  resolveMemoryPolicy,
} from '../memory-policy.js';

const SECRET = 'sk-abcdefghijklmnop';
const EMAIL = 'person@example.com';
const PHONE = '+1 415-555-2671';
const SSN = '123-45-6789';
const CARD = '4111 1111 1111 1111';
const PASSWORD = 'password=hunter2';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-memory-policy-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('resolveMemoryPolicy', () => {
  it('defaults to writes off and redaction on', () => {
    expect(DEFAULT_MEMORY_POLICY).toEqual({ writes: false, redact: true });
    expect(resolveMemoryPolicy({ env: {} })).toEqual({ writes: false, redact: true });
  });

  it('opts in through config or environment, with env taking precedence', () => {
    expect(resolveMemoryPolicy({ config: { memory: { writes: true } }, env: {} })).toEqual({
      writes: true,
      redact: true,
    });
    expect(resolveMemoryPolicy({ env: { DIRGHA_MEMORY_WRITES: '1' } })).toEqual({
      writes: true,
      redact: true,
    });
    expect(
      resolveMemoryPolicy({
        config: { memory: { writes: true } },
        env: { DIRGHA_MEMORY_WRITES: '0' },
      }),
    ).toEqual({ writes: false, redact: true });
    expect(resolveMemoryPolicy({ env: { DIRGHA_MEMORY_REDACT: 'false' } })).toEqual({
      writes: false,
      redact: false,
    });
    expect(
      resolveMemoryPolicy({ config: { memory: { writes: true, redact: false } }, env: {} }),
    ).toEqual({ writes: true, redact: false });
  });
});

describe('memory write opt-in', () => {
  it('blocks keyed and legacy writes by default with a named error', async () => {
    const keyed = createKeyedMemoryStore({ directory: dir, useFtsIndex: false });
    const legacy = createMemoryStore({ directory: dir, useFtsIndex: false });

    await expect(keyed.save('note', 'body')).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    await expect(
      legacy.upsert({
        id: 'note',
        type: 'user',
        name: 'Note',
        description: 'desc',
        body: 'body',
        createdAt: '',
        updatedAt: '',
      }),
    ).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    await expect(keyed.delete('note')).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(await keyed.list()).toEqual([]);
  });

  it('allows writes when opted in explicitly', async () => {
    const store = createKeyedMemoryStore({
      directory: dir,
      useFtsIndex: false,
      policy: { writes: true, redact: true },
    });
    await store.save('note', 'plain body');
    expect(await store.load('note')).toContain('plain body');
    await store.delete('note');
    expect(await store.list()).toEqual([]);
  });
});

describe('memory redaction', () => {
  it('redacts secrets and PII from text', () => {
    const text = `key ${SECRET} mail ${EMAIL} phone ${PHONE} ssn ${SSN} card ${CARD} ${PASSWORD}`;
    const redacted = redactMemoryText(text);
    for (const secret of [SECRET, EMAIL, PHONE, SSN, CARD, 'hunter2']) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain('[REDACTED]');
  });

  it('redacts name, description and body before writing to disk', async () => {
    const store = createKeyedMemoryStore({
      directory: dir,
      useFtsIndex: false,
      policy: { writes: true, redact: true },
    });
    await store.save('contact', {
      title: `Contact ${EMAIL}`,
      content: `Reach ${EMAIL} at ${PHONE}; token ${SECRET}; ${PASSWORD}`,
      tags: ['safe'],
    });

    const raw = await readFile(join(dir, 'contact.md'), 'utf8');
    const loaded = (await store.load('contact')) ?? '';
    for (const secret of [SECRET, EMAIL, PHONE, 'hunter2']) {
      expect(raw).not.toContain(secret);
      expect(loaded).not.toContain(secret);
    }
    expect(raw).toContain('[REDACTED]');
    expect(loaded).toContain('<!-- tags: safe -->');
  });

  it('can be explicitly disabled with redact: false', async () => {
    const store = createKeyedMemoryStore({
      directory: dir,
      useFtsIndex: false,
      policy: { writes: true, redact: false },
    });
    await store.save('raw', `keep ${SECRET} ${EMAIL}`);
    expect(await store.load('raw')).toContain(SECRET);
    expect(await store.load('raw')).toContain(EMAIL);
  });
});

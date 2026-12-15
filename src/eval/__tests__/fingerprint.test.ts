/**
 * Offline tests for the eval fingerprint.
 *
 * Git state is injected or read from a path that cannot be a repository, so
 * nothing here depends on the checkout the tests run in or on network access.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectFingerprint,
  fingerprintKey,
  hashJson,
  type EvalFingerprint,
} from '../fingerprint.js';

function missingDir(): string {
  return join(tmpdir(), `dirgha-fingerprint-missing-${randomUUID()}`);
}

function makeFingerprint(overrides: Partial<EvalFingerprint> = {}): EvalFingerprint {
  return {
    schemaVersion: 1,
    nodeVersion: 'v22.0.0',
    platform: 'linux',
    arch: 'x64',
    model: 'model-a',
    suiteHash: 'suite-hash',
    createdAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  };
}

describe('hashJson', () => {
  it('returns lowercase sha256 hex of canonical JSON', () => {
    // sha256('{"a":2,"b":1}')
    expect(hashJson({ b: 1, a: 2 })).toBe(
      'd3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772',
    );
    expect(hashJson({ a: 2, b: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is independent of object key insertion order, recursively', () => {
    const first = { z: 1, nested: { b: [1, 2], a: { y: true, x: null } } };
    const second = { nested: { a: { x: null, y: true }, b: [1, 2] }, z: 1 };
    expect(hashJson(first)).toBe(hashJson(second));
  });

  it('keeps array order significant', () => {
    expect(hashJson([1, 2])).not.toBe(hashJson([2, 1]));
  });

  it('hashes distinct values distinctly', () => {
    expect(hashJson('x')).not.toBe(hashJson('y'));
    expect(hashJson(null)).not.toBe(hashJson(undefined));
  });
});

describe('collectFingerprint', () => {
  it('uses injected git info and records runtime, model and hashes', async () => {
    const suite = { tasks: [{ id: 'task-1' }], name: 'fixture' };
    const fp = await collectFingerprint({
      cwd: missingDir(),
      model: 'model-a',
      provider: 'provider-a',
      harnessRecipe: 'recipe-a',
      suite,
      datasetHash: 'dataset-hash',
      git: { sha: 'abc123', dirty: true },
    });

    expect(fp.schemaVersion).toBe(1);
    expect(fp.gitSha).toBe('abc123');
    expect(fp.gitDirty).toBe(true);
    expect(fp.nodeVersion).toBe(process.version);
    expect(fp.platform).toBe(process.platform);
    expect(fp.arch).toBe(process.arch);
    expect(fp.model).toBe('model-a');
    expect(fp.provider).toBe('provider-a');
    expect(fp.harnessRecipe).toBe('recipe-a');
    expect(fp.suiteHash).toBe(hashJson(suite));
    expect(fp.datasetHash).toBe('dataset-hash');
    expect(new Date(fp.createdAt).toISOString()).toBe(fp.createdAt);
  });

  it('leaves optional fields absent when not supplied', async () => {
    const fp = await collectFingerprint({ cwd: missingDir(), model: 'model-a', suite: {} });

    expect(fp.gitSha).toBeUndefined();
    expect(fp.gitDirty).toBeUndefined();
    expect(fp.provider).toBeUndefined();
    expect(fp.harnessRecipe).toBeUndefined();
    expect(fp.datasetHash).toBeUndefined();
  });

  it('leaves git fields undefined when the working directory is not a repository', async () => {
    // A path that does not exist makes git fail regardless of any enclosing
    // checkout, so the result is deterministic on every machine.
    const fp = await collectFingerprint({ cwd: missingDir(), model: 'model-a', suite: {} });

    expect(fp.gitSha).toBeUndefined();
    expect(fp.gitDirty).toBeUndefined();
  });

  it('is deterministic for equal inputs apart from createdAt', async () => {
    const input = { cwd: missingDir(), model: 'model-a', suite: { a: 1 }, git: { sha: 's', dirty: false } };
    const first = await collectFingerprint(input);
    const second = await collectFingerprint(input);

    expect({ ...first, createdAt: '' }).toEqual({ ...second, createdAt: '' });
  });
});

describe('fingerprintKey', () => {
  const base = makeFingerprint({
    gitSha: 'abc123',
    gitDirty: false,
    provider: 'provider-a',
    harnessRecipe: 'recipe-a',
    datasetHash: 'dataset-hash',
  });

  it('is a short stable hex key', () => {
    expect(fingerprintKey(base)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprintKey(base)).toBe(fingerprintKey({ ...base }));
  });

  it('ignores fields that do not affect reproducibility', () => {
    const other = {
      ...base,
      nodeVersion: 'v0.0.0',
      platform: 'other',
      arch: 'other',
      createdAt: '2000-01-01T00:00:00.000Z',
    };
    expect(fingerprintKey(other)).toBe(fingerprintKey(base));
  });

  it.each([
    ['gitSha', { gitSha: 'def456' }],
    ['gitDirty', { gitDirty: true }],
    ['model', { model: 'model-b' }],
    ['provider', { provider: 'provider-b' }],
    ['harnessRecipe', { harnessRecipe: 'recipe-b' }],
    ['suiteHash', { suiteHash: 'suite-hash-b' }],
    ['datasetHash', { datasetHash: 'dataset-hash-b' }],
  ] as const)('changes when %s changes', (_field, override) => {
    expect(fingerprintKey({ ...base, ...override })).not.toBe(fingerprintKey(base));
  });

  it('treats absent optional fields as empty', () => {
    const minimal = makeFingerprint();
    expect(fingerprintKey(minimal)).toBe(
      fingerprintKey({ ...minimal, gitSha: undefined, provider: undefined }),
    );
    expect(fingerprintKey({ ...minimal, gitDirty: false })).not.toBe(fingerprintKey(minimal));
  });
});

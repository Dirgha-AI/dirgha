// Licensed under the Apache License, Version 2.0.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DatasetManifestError,
  datasetCachePath,
  loadDatasetManifest,
  parseDatasetManifest,
  verifyDatasetChecksum,
} from '../dataset.js';

// sha256('hello world')
const HELLO_SHA256 = 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9';

const VALID = {
  schemaVersion: 1,
  name: 'swe-bench-lite',
  version: '1.0.0',
  license: 'MIT',
  source: 'https://example.com/dataset.jsonl',
  sha256: HELLO_SHA256,
  path: 'swe-bench/lite.jsonl',
} as const;

function valid(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...VALID, ...overrides };
}

describe('parseDatasetManifest', () => {
  it('accepts a valid manifest and the optional task count', () => {
    expect(parseDatasetManifest(valid())).toEqual(VALID);
    expect(parseDatasetManifest(valid({ tasks: 300 }))).toEqual({ ...VALID, tasks: 300 });
  });

  it('returns only known fields', () => {
    const parsed = parseDatasetManifest(valid({ extra: 'ignored' }));
    expect(parsed).not.toHaveProperty('extra');
  });

  it('rejects non-objects', () => {
    for (const raw of [null, undefined, 1, 'x', []]) {
      expect(() => parseDatasetManifest(raw)).toThrow(DatasetManifestError);
    }
  });

  it('rejects a wrong schema version', () => {
    expect(() => parseDatasetManifest(valid({ schemaVersion: 2 }))).toThrow(/schemaVersion/);
    expect(() => parseDatasetManifest(valid({ schemaVersion: '1' }))).toThrow(/schemaVersion/);
  });

  it('names the offending field for missing or empty strings', () => {
    for (const field of ['name', 'version', 'license', 'source', 'path']) {
      expect(() => parseDatasetManifest(valid({ [field]: '' }))).toThrow(new RegExp(`manifest\\.${field}`));
      expect(() => parseDatasetManifest(valid({ [field]: 7 }))).toThrow(new RegExp(`manifest\\.${field}`));
    }
  });

  it('requires a lowercase 64-character sha256', () => {
    const bad = ['abc', HELLO_SHA256.toUpperCase(), 'g'.repeat(64), `${'a'.repeat(63)}Z`];
    for (const sha256 of bad) {
      expect(() => parseDatasetManifest(valid({ sha256 }))).toThrow(/sha256/);
    }
    expect(() => parseDatasetManifest(valid({ sha256: undefined }))).toThrow(/sha256/);
  });

  it('rejects absolute and parent-escaping paths', () => {
    const bad = ['../secrets.jsonl', 'data/../../secrets.jsonl', '/etc/passwd', 'C:\\data\\x.jsonl', ''];
    for (const path of bad) {
      expect(() => parseDatasetManifest(valid({ path }))).toThrow(DatasetManifestError);
    }
    // '.' is relative and stays inside the cache root.
    expect(parseDatasetManifest(valid({ path: '.' })).path).toBe('.');
    expect(parseDatasetManifest(valid({ path: './data/x.jsonl' })).path).toBe('./data/x.jsonl');
  });

  it('rejects traversal that only appears after backslash normalization', () => {
    const bad = ['..\\secrets.jsonl', 'data\\..\\..\\x', 'sub\\..\\..\\escape.jsonl', '..\\..'];
    for (const path of bad) {
      expect(() => parseDatasetManifest(valid({ path }))).toThrow(DatasetManifestError);
    }
    // A plain backslash path has no '..' segment, stays inside and is returned unchanged.
    expect(parseDatasetManifest(valid({ path: 'data\\x.jsonl' })).path).toBe('data\\x.jsonl');
  });

  it('rejects absolute Windows paths (drive, drive-relative, UNC, rooted)', () => {
    const bad = ['C:\\data\\x.jsonl', 'C:data\\x.jsonl', '\\\\server\\share\\x.jsonl', '\\data\\x.jsonl'];
    for (const path of bad) {
      expect(() => parseDatasetManifest(valid({ path }))).toThrow(DatasetManifestError);
    }
  });

  it('rejects non-positive or fractional task counts', () => {
    for (const tasks of [0, -1, 1.5, '10']) {
      expect(() => parseDatasetManifest(valid({ tasks }))).toThrow(/tasks/);
    }
  });
});

describe('loadDatasetManifest', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-dataset-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads and validates a manifest from disk', async () => {
    const path = join(dir, 'manifest.json');
    await writeFile(path, JSON.stringify(valid({ tasks: 12 })), 'utf8');
    await expect(loadDatasetManifest(path)).resolves.toEqual({ ...VALID, tasks: 12 });
  });

  it('wraps missing files, invalid JSON and invalid manifests', async () => {
    await expect(loadDatasetManifest(join(dir, 'missing.json'))).rejects.toBeInstanceOf(DatasetManifestError);

    const badJson = join(dir, 'bad.json');
    await writeFile(badJson, '{ not json', 'utf8');
    await expect(loadDatasetManifest(badJson)).rejects.toThrow(/failed to parse/);

    const badManifest = join(dir, 'bad-manifest.json');
    await writeFile(badManifest, JSON.stringify(valid({ schemaVersion: 2 })), 'utf8');
    await expect(loadDatasetManifest(badManifest)).rejects.toThrow(/schemaVersion/);
  });
});

describe('datasetCachePath', () => {
  it('joins the cache root and the manifest path', () => {
    const manifest = parseDatasetManifest(VALID);
    expect(datasetCachePath(manifest, '/cache')).toBe(join('/cache', VALID.path));
  });

  it('applies the path safety rule to hand-built manifests', () => {
    const manifest = { ...parseDatasetManifest(VALID), path: '../escape.jsonl' };
    expect(() => datasetCachePath(manifest, '/cache')).toThrow(DatasetManifestError);
    const absolute = { ...parseDatasetManifest(VALID), path: '/etc/passwd' };
    expect(() => datasetCachePath(absolute, '/cache')).toThrow(DatasetManifestError);
  });

  it('rejects hand-built manifest paths that normalize outside the cache root', () => {
    const manifest = parseDatasetManifest(VALID);
    const escaping = ['data/../../secrets.jsonl', '..\\secrets.jsonl', 'a/b/../../../x', '..'];
    for (const path of escaping) {
      expect(() => datasetCachePath({ ...manifest, path }, '/cache')).toThrow(DatasetManifestError);
    }
  });
});

describe('verifyDatasetChecksum', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dirgha-dataset-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('compares the file digest case-insensitively', async () => {
    const path = join(dir, 'data.txt');
    await writeFile(path, 'hello world', 'utf8');
    await expect(verifyDatasetChecksum(path, HELLO_SHA256)).resolves.toBe(true);
    await expect(verifyDatasetChecksum(path, HELLO_SHA256.toUpperCase())).resolves.toBe(true);
    await expect(verifyDatasetChecksum(path, 'a'.repeat(64))).resolves.toBe(false);
  });

  it('fails when the content changes', async () => {
    const path = join(dir, 'data.txt');
    await writeFile(path, 'hello world!', 'utf8');
    await expect(verifyDatasetChecksum(path, HELLO_SHA256)).resolves.toBe(false);
  });

  it('rejects a missing file with the raw ENOENT error, not DatasetManifestError', async () => {
    const missing = join(dir, 'missing.bin');
    const error = await verifyDatasetChecksum(missing, HELLO_SHA256).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DatasetManifestError);
    expect((error as Error & { code?: string }).code).toBe('ENOENT');
  });
});

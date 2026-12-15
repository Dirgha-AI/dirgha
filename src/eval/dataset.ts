// Licensed under the Apache License, Version 2.0.

/**
 * Eval dataset manifests.
 *
 * A manifest is a small JSON descriptor that pins a dataset file by a
 * relative path and a sha256 digest. The dataset itself is fetched out of
 * band; this module only parses the descriptor, resolves its cache path and
 * verifies the bytes on disk.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export interface DatasetManifest {
  schemaVersion: 1;
  name: string;
  version: string;
  license: string;
  source: string;
  sha256: string;
  path: string;
  tasks?: number;
}

export class DatasetManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatasetManifestError';
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireString(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DatasetManifestError(`manifest.${field} must be a non-empty string`);
  }
  return value;
}

/**
 * A dataset path must stay inside the cache root: relative, non-empty and
 * free of `..` segments (both separators are checked so a manifest written
 * on Windows cannot escape on POSIX or vice versa).
 */
function assertSafeRelativePath(value: string, field: string): string {
  const normalized = value.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (
    normalized.trim().length === 0 ||
    isAbsolute(normalized) ||
    /^[A-Za-z]:/.test(normalized) ||
    segments.includes('..')
  ) {
    throw new DatasetManifestError(`${field} must be a non-empty relative path without '..' segments: ${value}`);
  }
  return value;
}

export function parseDatasetManifest(raw: unknown): DatasetManifest {
  if (!isRecord(raw)) {
    throw new DatasetManifestError('manifest must be a JSON object');
  }
  if (raw.schemaVersion !== 1) {
    throw new DatasetManifestError('manifest.schemaVersion must be 1');
  }
  const name = requireString(raw, 'name');
  const version = requireString(raw, 'version');
  const license = requireString(raw, 'license');
  const source = requireString(raw, 'source');
  const sha256 = requireString(raw, 'sha256');
  if (!SHA256_HEX.test(sha256)) {
    throw new DatasetManifestError('manifest.sha256 must be 64 lowercase hex characters');
  }
  const path = assertSafeRelativePath(requireString(raw, 'path'), 'manifest.path');
  const manifest: DatasetManifest = { schemaVersion: 1, name, version, license, source, sha256, path };
  if (raw.tasks !== undefined) {
    if (typeof raw.tasks !== 'number' || !Number.isInteger(raw.tasks) || raw.tasks <= 0) {
      throw new DatasetManifestError('manifest.tasks must be a positive integer');
    }
    manifest.tasks = raw.tasks;
  }
  return manifest;
}

export async function loadDatasetManifest(path: string): Promise<DatasetManifest> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new DatasetManifestError(`failed to read dataset manifest ${path}: ${errorMessage(err)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new DatasetManifestError(`failed to parse dataset manifest ${path}: ${errorMessage(err)}`);
  }
  return parseDatasetManifest(raw);
}

export function datasetCachePath(manifest: DatasetManifest, cacheRoot: string): string {
  return join(cacheRoot, assertSafeRelativePath(manifest.path, 'manifest.path'));
}

export async function verifyDatasetChecksum(path: string, expectedSha256: string): Promise<boolean> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch (err) {
    throw new DatasetManifestError(`failed to read dataset file ${path}: ${errorMessage(err)}`);
  }
  const actual = createHash('sha256').update(data).digest('hex');
  return actual === expectedSha256.toLowerCase();
}

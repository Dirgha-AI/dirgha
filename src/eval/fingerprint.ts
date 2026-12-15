/**
 * Eval fingerprint: the reproducibility key for an eval run.
 *
 * A fingerprint records the things that can change a result without changing
 * the prompt: the git state, the runtime, the model and provider, the harness
 * recipe, and content hashes of the suite and dataset. `hashJson` canonicalises
 * JSON-ish values by sorting object keys recursively so the same document
 * always hashes the same, independent of property insertion order.
 *
 * Git state is read with `execFile` (no shell) and is best-effort: outside a
 * checkout the git fields are simply absent. Callers that already know the git
 * state can inject it instead.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

export interface EvalFingerprint {
  schemaVersion: 1;
  gitSha?: string;
  gitDirty?: boolean;
  nodeVersion: string;
  platform: string;
  arch: string;
  model: string;
  provider?: string;
  harnessRecipe?: string;
  suiteHash: string;
  datasetHash?: string;
  createdAt: string;
}

export interface CollectFingerprintInput {
  cwd: string;
  model: string;
  provider?: string;
  harnessRecipe?: string;
  suite: unknown;
  datasetHash?: string;
  git?: { sha: string; dirty: boolean };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
      }
      return sorted;
    }
  }
  return value;
}

/**
 * Lowercase sha256 hex of the value's canonical JSON: object keys are sorted
 * recursively, arrays keep their order. Non-plain objects (Date, Map, class
 * instances) are hashed through their own JSON representation.
 */
export function hashJson(value: unknown): string {
  const json = JSON.stringify(canonicalize(value));
  return sha256Hex(json === undefined ? 'undefined' : json);
}

function execFileAsync(
  file: string,
  args: string[],
  options: { cwd: string },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function readGitState(cwd: string): Promise<{ sha?: string; dirty?: boolean }> {
  const state: { sha?: string; dirty?: boolean } = {};
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd });
    const sha = stdout.trim();
    if (sha.length > 0) {
      state.sha = sha;
    }
  } catch {
    // Not a git checkout, or git is unavailable: leave gitSha undefined.
  }
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd });
    state.dirty = stdout.trim().length > 0;
  } catch {
    // Leave gitDirty undefined when the working tree cannot be inspected.
  }
  return state;
}

export async function collectFingerprint(input: CollectFingerprintInput): Promise<EvalFingerprint> {
  const git = input.git ?? (await readGitState(input.cwd));
  const fingerprint: EvalFingerprint = {
    schemaVersion: 1,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    model: input.model,
    suiteHash: hashJson(input.suite),
    createdAt: new Date().toISOString(),
  };
  if (git.sha !== undefined) {
    fingerprint.gitSha = git.sha;
  }
  if (git.dirty !== undefined) {
    fingerprint.gitDirty = git.dirty;
  }
  if (input.provider !== undefined) {
    fingerprint.provider = input.provider;
  }
  if (input.harnessRecipe !== undefined) {
    fingerprint.harnessRecipe = input.harnessRecipe;
  }
  if (input.datasetHash !== undefined) {
    fingerprint.datasetHash = input.datasetHash;
  }
  return fingerprint;
}

/**
 * Short stable key (16 hex chars of sha256) over the fields that affect
 * reproducibility. Absent optional fields hash as the empty string, so
 * `undefined` and an omitted field produce the same key.
 */
export function fingerprintKey(fp: EvalFingerprint): string {
  const parts = [
    fp.gitSha ?? '',
    fp.gitDirty === undefined ? '' : String(fp.gitDirty),
    fp.model,
    fp.provider ?? '',
    fp.harnessRecipe ?? '',
    fp.suiteHash,
    fp.datasetHash ?? '',
  ];
  return sha256Hex(parts.join('|')).slice(0, 16);
}

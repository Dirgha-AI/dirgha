/**
 * Consolidated security regressions for the eval spine.
 *
 * Each test pins one Wave 2b fix from
 * `research/evidence-spine/reviews/security-wave1.md`:
 *
 *   SEC-03  an option-like git commit is rejected before git sees it
 *   SEC-08  an escaping symlink in the archive is removed, inside links kept
 *   SEC-07  a hardlinked artifact cannot be used as an outside-file oracle
 *   SEC-10  an oversized artifact is rejected instead of buffered
 *   SEC-02  an acceptance command does not inherit host environment secrets
 *   SEC-09  a timed-out command takes its grandchildren down with it
 *   SEC-01  a planted secret never reaches writeTrajectoriesJsonl output
 *
 * Real modules only, every fixture under os.tmpdir(), no network, no model
 * calls. All secrets below are obviously fake values.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  access,
  link,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializeGitArchive } from '../sandbox.js';
import { appendStep, createTrajectory, finalizeTrajectory } from '../trajectory.js';
import { writeTrajectoriesJsonl } from '../trajectory-io.js';
import { MAX_ARTIFACT_BYTES, verifyArtifact, verifyCommand } from '../verifier.js';

const FIXED_NOW = '2026-12-15T00:00:00.000Z';
const FAKE_SK_KEY = 'sk-fake-1234567890abcdef';
const FAKE_AWS_KEY = 'AKIAFAKEFAKEFAKE1234';
const FAKE_GITHUB_TOKEN = 'ghp_fakefakefakefakefakefakefake123456';
const FAKE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEfakefakefakefakefake',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

const scratch: string[] = [];

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function run(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(file, args, { cwd }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

async function initRepo(prefix: string): Promise<string> {
  const repo = await scratchDir(prefix);
  await run('git', ['init', '--quiet'], repo);
  await run('git', ['config', 'user.email', 'eval@example.com'], repo);
  await run('git', ['config', 'user.name', 'Eval Security'], repo);
  await run('git', ['config', 'commit.gpgsign', 'false'], repo);
  return repo;
}

async function commitAll(repo: string, message: string): Promise<string> {
  await run('git', ['add', '.'], repo);
  await run('git', ['commit', '--quiet', '-m', message], repo);
  return (await run('git', ['rev-parse', 'HEAD'], repo)).trim();
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('SEC-03: git commit validation', () => {
  it('rejects option-like commits and writes nothing', async () => {
    const repo = await initRepo('security-regression-repo-');
    await writeFile(join(repo, 'tracked.txt'), 'tracked\n');
    const commit = await commitAll(repo, 'one');
    const dest = join(await scratchDir('security-regression-dest-'), 'materialized');
    const stolen = join(await scratchDir('security-regression-stolen-'), 'pwn.tar');

    // Without validation git parses these as options: `--output` writes the
    // archive to an arbitrary host path, `--add-file` reads an arbitrary one.
    for (const bad of [`--output=${stolen}`, '--add-file=/etc/hostname', 'HEAD', commit.slice(0, 12)]) {
      await expect(materializeGitArchive(repo, bad, dest)).rejects.toThrow(/invalid commit/);
    }

    await expect(access(stolen)).rejects.toThrow();
    await expect(access(dest)).rejects.toThrow();
  });
});

describe('SEC-08: archive symlink neutralization', () => {
  it.runIf(process.platform !== 'win32')(
    'removes a symlink escaping the destination and keeps an inside link',
    async () => {
      const repo = await initRepo('security-regression-link-repo-');
      const outside = await scratchDir('security-regression-link-outside-');
      await writeFile(join(outside, 'secret.txt'), 'secret');
      await writeFile(join(repo, 'kept.txt'), 'kept\n');
      await symlink(outside, join(repo, 'escape'), 'dir');
      await symlink('kept.txt', join(repo, 'inside-link'));
      const commit = await commitAll(repo, 'links');
      const dest = join(await scratchDir('security-regression-link-dest-'), 'materialized');

      await expect(materializeGitArchive(repo, commit, dest)).rejects.toThrow(
        /escaping the destination/,
      );

      // The escaping link is gone; the tree is still usable otherwise.
      await expect(lstat(join(dest, 'escape'))).rejects.toThrow();
      expect(await readFile(join(dest, 'kept.txt'), 'utf8')).toBe('kept\n');
      expect(await readFile(join(dest, 'inside-link'), 'utf8')).toBe('kept\n');
    },
  );
});

describe('SEC-07: hardlinked artifact', () => {
  it.runIf(process.platform !== 'win32')(
    'rejects a hardlink to a file outside the root instead of reading it',
    async () => {
      const root = await scratchDir('security-regression-root-');
      const outside = await scratchDir('security-regression-outside-');
      const secret = join(outside, 'secret.txt');
      await writeFile(secret, 'TOP SECRET');
      await link(secret, join(root, 'hard.txt'));

      // `containsAnyOf` would turn a pass into a content oracle for the
      // outside file, so the hardlink must be rejected before the read.
      const result = await verifyArtifact(root, {
        path: 'hard.txt',
        containsAnyOf: ['TOP SECRET'],
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('hard links');
    },
  );
});

describe('SEC-10: artifact size cap', () => {
  it('rejects an artifact over the default cap and over a per-check cap', async () => {
    const root = await scratchDir('security-regression-size-');

    await writeFile(join(root, 'big.txt'), Buffer.alloc(MAX_ARTIFACT_BYTES + 1, 0x61));
    const oversized = await verifyArtifact(root, { path: 'big.txt' });
    expect(oversized.ok).toBe(false);
    expect(oversized.reason).toContain(`exceeds ${MAX_ARTIFACT_BYTES} byte limit`);

    await writeFile(join(root, 'small.txt'), '0123456789');
    const capped = await verifyArtifact(root, { path: 'small.txt', maxBytes: 4 });
    expect(capped.ok).toBe(false);
    expect(capped.reason).toContain('exceeds 4 byte limit');
  });
});

describe('SEC-02: acceptance command environment', () => {
  it('does not inherit a secret from the host environment', async () => {
    const root = await scratchDir('security-regression-env-');
    process.env.SECURITY_REGRESSION_SECRET = 'leaked';
    try {
      const result = await verifyCommand(
        root,
        'node -e "process.stdout.write(process.env.SECURITY_REGRESSION_SECRET ?? \'absent\')"',
      );
      expect(result.ok).toBe(true);
      expect(result.stdout).toBe('absent');
    } finally {
      delete process.env.SECURITY_REGRESSION_SECRET;
    }
  });
});

describe('SEC-09: timeout process-group kill', () => {
  it.runIf(process.platform !== 'win32')(
    'kills grandchildren when the command times out',
    async () => {
      const root = await scratchDir('security-regression-timeout-');
      const pidFile = join(root, 'grandchild.pid');
      let pid: number | undefined;
      try {
        const result = await verifyCommand(root, `sleep 30 & echo $! > "${pidFile}"; wait`, {
          timeoutMs: 500,
        });
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(124);

        pid = Number((await readFile(pidFile, 'utf8')).trim());
        expect(Number.isInteger(pid)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(await waitForProcessExit(pid)).toBe(true);
      } finally {
        if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }
    },
  );
});

describe('SEC-01: trajectory persistence redaction', () => {
  it('never writes a planted secret to the JSONL output', async () => {
    const dir = await scratchDir('security-regression-trajectory-');
    const path = join(dir, 'trajectories.jsonl');

    const record = createTrajectory({
      runId: 'run-1',
      taskId: 'task-1',
      suite: 'security',
      model: 'fixture-model',
      startedAt: FIXED_NOW,
    });
    appendStep(record, {
      type: 'message',
      role: 'assistant',
      content: `here is the key ${FAKE_SK_KEY}`,
      at: FIXED_NOW,
    });
    appendStep(record, {
      type: 'tool_result',
      toolOutput: `GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`,
      at: FIXED_NOW,
    });
    appendStep(record, {
      type: 'tool_call',
      toolName: 'read',
      toolInput: {
        apiKey: FAKE_SK_KEY,
        aws: FAKE_AWS_KEY,
        pem: FAKE_PEM,
        error: Object.assign(new Error(`boom ${FAKE_SK_KEY}`), { apiKey: FAKE_SK_KEY }),
        buffer: Buffer.from(`API_KEY=${FAKE_AWS_KEY}`),
      },
      at: FIXED_NOW,
    });
    record.fingerprint = { gitSha: 'abc123', note: FAKE_SK_KEY };
    finalizeTrajectory(record, { ok: false, reason: `provider rejected ${FAKE_SK_KEY}` });

    await writeTrajectoriesJsonl(path, [record]);

    const text = await readFile(path, 'utf8');
    for (const secret of [FAKE_SK_KEY, FAKE_AWS_KEY, FAKE_GITHUB_TOKEN, 'MIIEfake']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[REDACTED]');
  });
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (process.platform === 'linux') {
    // Containers whose PID 1 does not reap leave a killed grandchild as a
    // zombie: signal 0 still succeeds, but the process has already exited.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      if (close >= 0) {
        const state = stat.slice(close + 1).trim().split(/\s+/)[0];
        if (state === 'Z' || state === 'X') return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    }
  }
  return true;
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !processExists(pid);
}

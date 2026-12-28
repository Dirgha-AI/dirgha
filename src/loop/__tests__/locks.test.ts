import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireScopeLock,
  isLockStale,
  readLocks,
  reclaimStaleLocks,
  releaseScopeLock,
  writeLocks,
} from '../locks.js';

let dir: string;
let lockPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dirgha-loop-locks-'));
  lockPath = join(dir, 'locks.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('loop scope locks', () => {
  it('acquires a lock and blocks overlapping scopes', async () => {
    const first = await acquireScopeLock(lockPath, {
      ticket: 'local-1',
      branch: 'loop/local-1-a',
      paths: ['src/work/**'],
      pid: process.pid,
    });
    expect(first.acquired).toBe(true);
    const second = await acquireScopeLock(lockPath, {
      ticket: 'local-2',
      branch: 'loop/local-2-b',
      paths: ['src/work/agent.ts'],
      pid: process.pid,
    });
    expect(second.acquired).toBe(false);
    expect(second.conflicts.map((lock) => lock.ticket)).toEqual(['local-1']);
    const third = await acquireScopeLock(lockPath, {
      ticket: 'local-3',
      branch: 'loop/local-3-c',
      paths: ['src/pr/**'],
      pid: process.pid,
    });
    expect(third.acquired).toBe(true);
    expect((await readLocks(lockPath)).map((lock) => lock.ticket).sort()).toEqual(['local-1', 'local-3']);
  });

  it('is idempotent for the same ticket and releases cleanly', async () => {
    await acquireScopeLock(lockPath, { ticket: 'local-1', branch: 'b', paths: ['src/work/**'], pid: process.pid });
    const again = await acquireScopeLock(lockPath, { ticket: 'local-1', branch: 'b', paths: ['src/work/**'], pid: process.pid });
    expect(again.acquired).toBe(true);
    expect(await readLocks(lockPath)).toHaveLength(1);
    expect(await releaseScopeLock(lockPath, 'local-1')).toBe(true);
    expect(await readLocks(lockPath)).toHaveLength(0);
    expect(await releaseScopeLock(lockPath, 'local-1')).toBe(false);
  });

  it('reclaims locks whose pid is gone or whose TTL expired', async () => {
    const now = new Date('2026-12-28T10:00:00Z');
    await writeLocks(lockPath, [
      { ticket: 'dead', branch: 'b1', paths: ['src/a/**'], pid: 999999, acquiredAt: now.toISOString(), ttlSeconds: 3600 },
      { ticket: 'expired', branch: 'b2', paths: ['src/b/**'], pid: process.pid, acquiredAt: '2026-12-28T00:00:00Z', ttlSeconds: 60 },
      { ticket: 'live', branch: 'b3', paths: ['src/c/**'], pid: process.pid, acquiredAt: now.toISOString(), ttlSeconds: 3600 },
    ]);
    expect(isLockStale({ ticket: 'x', branch: 'b', paths: [], pid: 999999, acquiredAt: now.toISOString(), ttlSeconds: 3600 }, now.getTime(), () => false)).toBe(true);
    const reclaimed = await reclaimStaleLocks(lockPath, { now: () => now, isAlive: (pid) => pid === process.pid });
    expect(reclaimed.map((lock) => lock.ticket).sort()).toEqual(['dead', 'expired']);
    expect((await readLocks(lockPath)).map((lock) => lock.ticket)).toEqual(['live']);
  });
});

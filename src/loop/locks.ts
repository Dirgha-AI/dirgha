/**
 * loop/locks.ts — file-scope locks for parallel workers.
 *
 * A lock records the ticket, branch, declared scope globs and the owning
 * process. Two tickets whose globs overlap cannot hold locks at the same
 * time. Locks whose pid is gone or whose TTL has expired are reclaimed on
 * the next tick so a crashed worker never wedges the queue.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { scopesOverlap } from './scope.js';
import type { ScopeLock } from './types.js';

export const DEFAULT_LOCK_TTL_SECONDS = 6 * 60 * 60;

interface LockFile {
  version: 1;
  locks: ScopeLock[];
}

export async function readLocks(path: string): Promise<ScopeLock[]> {
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockFile>;
    return Array.isArray(parsed.locks) ? parsed.locks : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeLocks(path: string, locks: readonly ScopeLock[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  const body: LockFile = { version: 1, locks: [...locks] };
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

export function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isLockStale(
  lock: ScopeLock,
  nowMs: number,
  isAlive: (pid: number | undefined) => boolean = isPidAlive,
): boolean {
  const acquired = Date.parse(lock.acquiredAt);
  if (Number.isFinite(acquired) && nowMs - acquired > lock.ttlSeconds * 1000) return true;
  if (lock.pid !== undefined && !isAlive(lock.pid)) return true;
  return false;
}

export interface AcquireLockInput {
  ticket: string;
  branch: string;
  paths: string[];
  worktree?: string;
  pid?: number;
  ttlSeconds?: number;
}

export interface AcquireLockResult {
  acquired: boolean;
  conflicts: ScopeLock[];
  lock?: ScopeLock;
}

export interface LockOptions {
  now?: () => Date;
  isAlive?: (pid: number | undefined) => boolean;
}

/** Reclaim stale locks in place; returns the locks that were removed. */
export async function reclaimStaleLocks(path: string, options: LockOptions = {}): Promise<ScopeLock[]> {
  const nowMs = (options.now ? options.now() : new Date()).getTime();
  const locks = await readLocks(path);
  const stale = locks.filter((lock) => isLockStale(lock, nowMs, options.isAlive));
  if (stale.length === 0) return [];
  const kept = locks.filter((lock) => !isLockStale(lock, nowMs, options.isAlive));
  await writeLocks(path, kept);
  return stale;
}

/**
 * Acquire a scope lock when no live lock overlaps the requested paths.
 * Re-acquiring the same ticket's own lock is idempotent.
 */
export async function acquireScopeLock(
  path: string,
  input: AcquireLockInput,
  options: LockOptions = {},
): Promise<AcquireLockResult> {
  const now = options.now ? options.now() : new Date();
  const nowMs = now.getTime();
  const isAlive = options.isAlive ?? isPidAlive;
  const locks = await readLocks(path);
  const live = locks.filter((lock) => !isLockStale(lock, nowMs, isAlive));
  const own = live.find((lock) => lock.ticket === input.ticket);
  const others = live.filter((lock) => lock.ticket !== input.ticket);
  const conflicts = others.filter((lock) => scopesOverlap(lock.paths, input.paths));
  if (conflicts.length > 0) {
    if (live.length !== locks.length) await writeLocks(path, live);
    return { acquired: false, conflicts };
  }
  const lock: ScopeLock = {
    ticket: input.ticket,
    branch: input.branch,
    paths: [...input.paths],
    ...(input.worktree ? { worktree: input.worktree } : {}),
    ...(input.pid !== undefined ? { pid: input.pid } : {}),
    acquiredAt: own?.acquiredAt ?? now.toISOString(),
    ttlSeconds: input.ttlSeconds ?? DEFAULT_LOCK_TTL_SECONDS,
  };
  const next = [...others, lock];
  await writeLocks(path, next);
  return { acquired: true, conflicts: [], lock };
}

export async function releaseScopeLock(path: string, ticket: string): Promise<boolean> {
  const locks = await readLocks(path);
  const next = locks.filter((lock) => lock.ticket !== ticket);
  if (next.length === locks.length) return false;
  await writeLocks(path, next);
  return true;
}

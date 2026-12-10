/**
 * Atomic local release state for stack upgrades and rollback.
 *
 * The current and previous lockfiles are persisted under `.dirgha/`. Service
 * replacement is fail-closed: a failed upgrade restores the previous lock and
 * attempts to restart the previous services before reporting the error.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadLockfile } from "./io.js";
import {
  startStackServices,
  stopStackServices,
  stackServicesStatePath,
  type StackServicesState,
} from "./supervisor.js";
import type { StackLockfile } from "./types.js";
import { assertStackLockfile } from "./validation.js";

const RELEASE_SCHEMA = "dirgha.stack-release/1" as const;

export interface StackReleaseRecord {
  readonly lockPath: string;
  readonly baseDir: string;
  readonly modulesPath: string;
}

export interface StackReleaseState {
  readonly schema: typeof RELEASE_SCHEMA;
  readonly current: StackReleaseRecord;
  readonly previous: StackReleaseRecord | null;
  readonly updatedAt: string;
}

export interface StackReleaseResult {
  readonly state: StackServicesState;
  readonly release: StackReleaseState;
}

export function stackReleaseStatePath(cwd: string): string {
  return join(cwd, ".dirgha", "stack-release.json");
}

export function stackLockPath(cwd: string): string {
  return join(cwd, ".dirgha", "stack.lock.json");
}

export function stackPreviousLockPath(cwd: string): string {
  return join(cwd, ".dirgha", "stack.lock.previous.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isReleaseRecord(value: unknown): value is StackReleaseRecord {
  return (
    isRecord(value) &&
    isNonEmptyString(value.lockPath) &&
    isNonEmptyString(value.baseDir) &&
    isNonEmptyString(value.modulesPath)
  );
}

function parseReleaseState(value: unknown): StackReleaseState {
  if (
    !isRecord(value) ||
    value.schema !== RELEASE_SCHEMA ||
    !isReleaseRecord(value.current) ||
    (value.previous !== null && !isReleaseRecord(value.previous)) ||
    !isNonEmptyString(value.updatedAt)
  ) {
    throw new Error("invalid stack release state");
  }
  return value as unknown as StackReleaseState;
}

export async function readStackReleaseState(cwd: string): Promise<StackReleaseState | null> {
  try {
    const text = await readFile(stackReleaseStatePath(cwd), "utf8");
    return parseReleaseState(JSON.parse(text) as unknown);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporaryPath, path);
}

export async function writeRuntimeLock(path: string, lock: StackLockfile): Promise<void> {
  assertStackLockfile(lock);
  await writeJsonAtomic(path, lock);
}

export function sameStackLock(left: StackLockfile, right: StackLockfile): boolean {
  const stable = (lock: StackLockfile): string => JSON.stringify({
    stack: lock.stack,
    profile: lock.profile,
    modules: lock.modules,
    policy: lock.policy,
    evidence: lock.evidence,
    controlPlane: lock.controlPlane,
    compatibility: lock.compatibility,
    services: lock.services,
  });
  return stable(left) === stable(right);
}

export async function initializeStackRelease(
  cwd: string,
  lock: StackLockfile,
  record: StackReleaseRecord,
): Promise<StackReleaseState> {
  if (await readStackReleaseState(cwd)) {
    throw new Error("stack release state already exists; use dirgha stack upgrade");
  }
  if (!isReleaseRecord(record)) throw new Error("invalid stack release record");
  const release: StackReleaseState = {
    schema: RELEASE_SCHEMA,
    current: { ...record, lockPath: stackLockPath(cwd) },
    previous: null,
    updatedAt: new Date().toISOString(),
  };
  await writeRuntimeLock(stackLockPath(cwd), lock);
  try {
    await writeJsonAtomic(stackReleaseStatePath(cwd), release);
  } catch (error) {
    await rm(stackLockPath(cwd), { force: true });
    throw error;
  }
  return release;
}

async function stopIfRunning(cwd: string): Promise<void> {
  try {
    await stopStackServices(stackServicesStatePath(cwd));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Replace the current release after the caller has verified nextLock artifacts. */
export async function upgradeStackRelease(
  cwd: string,
  nextLock: StackLockfile,
  nextRecord: StackReleaseRecord,
): Promise<StackReleaseResult> {
  const release = await readStackReleaseState(cwd);
  if (!release) throw new Error("no stack release found; run dirgha stack up first");
  if (!isReleaseRecord(nextRecord)) throw new Error("invalid stack release record");
  const currentLock = await loadLockfile(release.current.lockPath);
  const previousLockBefore = release.previous ? await loadLockfile(release.previous.lockPath) : null;

  try {
    await stopIfRunning(cwd);
    await writeRuntimeLock(stackPreviousLockPath(cwd), currentLock);
    await writeRuntimeLock(stackLockPath(cwd), nextLock);
    const nextRelease: StackReleaseState = {
      schema: RELEASE_SCHEMA,
      current: { ...nextRecord, lockPath: stackLockPath(cwd) },
      previous: { ...release.current, lockPath: stackPreviousLockPath(cwd) },
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(stackReleaseStatePath(cwd), nextRelease);
    const state = await startStackServices(
      nextLock.services ?? {},
      nextRecord.baseDir,
      stackServicesStatePath(cwd),
    );
    return { state, release: nextRelease };
  } catch (error) {
    const rollbackErrors: string[] = [];
    try {
      await writeRuntimeLock(stackLockPath(cwd), currentLock);
      if (previousLockBefore) await writeRuntimeLock(stackPreviousLockPath(cwd), previousLockBefore);
      else await rm(stackPreviousLockPath(cwd), { force: true });
      await writeJsonAtomic(stackReleaseStatePath(cwd), release);
    } catch (rollbackError) {
      rollbackErrors.push(`release restore failed: ${errorMessage(rollbackError)}`);
    }
    try {
      await startStackServices(
        currentLock.services ?? {},
        release.current.baseDir,
        stackServicesStatePath(cwd),
      );
    } catch (rollbackError) {
      rollbackErrors.push(`service rollback failed: ${errorMessage(rollbackError)}`);
    }
    throw new Error(
      `stack upgrade failed: ${errorMessage(error)}${rollbackErrors.length > 0 ? `; ${rollbackErrors.join("; ")}` : ""}`,
    );
  }
}

/** Restore the previous release after the caller has verified its artifacts. */
export async function rollbackStackRelease(cwd: string): Promise<StackReleaseResult> {
  const release = await readStackReleaseState(cwd);
  if (!release) throw new Error("no stack release found; run dirgha stack up first");
  if (!release.previous) throw new Error("no previous stack release is available");
  const currentLock = await loadLockfile(release.current.lockPath);
  const previousLock = await loadLockfile(release.previous.lockPath);

  try {
    await stopIfRunning(cwd);
    await writeRuntimeLock(stackPreviousLockPath(cwd), currentLock);
    await writeRuntimeLock(stackLockPath(cwd), previousLock);
    const nextRelease: StackReleaseState = {
      schema: RELEASE_SCHEMA,
      current: { ...release.previous, lockPath: stackLockPath(cwd) },
      previous: { ...release.current, lockPath: stackPreviousLockPath(cwd) },
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(stackReleaseStatePath(cwd), nextRelease);
    const state = await startStackServices(
      previousLock.services ?? {},
      release.previous.baseDir,
      stackServicesStatePath(cwd),
    );
    return { state, release: nextRelease };
  } catch (error) {
    const rollbackErrors: string[] = [];
    try {
      await writeRuntimeLock(stackLockPath(cwd), currentLock);
      await writeRuntimeLock(stackPreviousLockPath(cwd), previousLock);
      await writeJsonAtomic(stackReleaseStatePath(cwd), release);
    } catch (rollbackError) {
      rollbackErrors.push(`release restore failed: ${errorMessage(rollbackError)}`);
    }
    try {
      await startStackServices(
        currentLock.services ?? {},
        release.current.baseDir,
        stackServicesStatePath(cwd),
      );
    } catch (rollbackError) {
      rollbackErrors.push(`service rollback failed: ${errorMessage(rollbackError)}`);
    }
    throw new Error(
      `stack rollback failed: ${errorMessage(error)}${rollbackErrors.length > 0 ? `; ${rollbackErrors.join("; ")}` : ""}`,
    );
  }
}

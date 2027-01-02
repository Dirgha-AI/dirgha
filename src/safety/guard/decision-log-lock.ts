/**
 * Cross-process file lock for Guard decision-log appends.
 *
 * A sidecar file (`<resolved log path>.lock`) is created atomically with
 * `O_CREAT | O_EXCL` (`writeFile(..., { flag: "wx" })`). The lock records the
 * owner PID, acquisition timestamp and a random token. Acquisition retries with
 * bounded exponential backoff up to `GUARD_LOG_LOCK_TIMEOUT_MS` and fails closed
 * with `GuardDecisionLogLockError` (`guard_decision_log_lock_timeout`) rather
 * than appending without the lock.
 *
 * A lock is stale when its owner PID is no longer alive, or when it is older
 * than `GUARD_LOG_LOCK_STALE_MS`. Reclaiming a stale lock atomically renames it
 * out of the acquisition path and verifies the moved bytes still match the stale
 * snapshot before deleting them; normal release only unlinks a lock whose token
 * matches the token this process acquired.
 *
 * Limits: this relies on local filesystem `O_EXCL` and `rename` semantics and a
 * shared wall clock. NFS/network filesystems with weak `O_EXCL` or skewing
 * clocks between hosts are not a supported coordination medium. PID reuse is
 * handled by the age threshold (a reused PID keeps the lock until it ages out);
 * a live process holding a lock longer than the stale threshold can have its
 * lock reclaimed.
 */

import { randomBytes } from "node:crypto";
import {
  link,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ensurePrivateDir } from "../../utils/fs.js";

export const GUARD_DECISION_LOG_LOCK_SCHEMA =
  "dirgha.guard.decision-log.lock.v1" as const;

/** Maximum time to wait for the cross-process append lock. */
export const GUARD_LOG_LOCK_TIMEOUT_MS = 10_000;
/** A lock older than this (or whose owner PID is dead) may be reclaimed. */
export const GUARD_LOG_LOCK_STALE_MS = 30_000;
/** Initial retry delay while waiting for a held lock. */
export const GUARD_LOG_LOCK_RETRY_MIN_MS = 10;
/** Maximum retry delay while waiting for a held lock. */
export const GUARD_LOG_LOCK_RETRY_MAX_MS = 100;

export type GuardDecisionLogLockErrorCode =
  | "guard_decision_log_lock_timeout"
  | "guard_decision_log_lock_failed";

export class GuardDecisionLogLockError extends Error {
  readonly code: GuardDecisionLogLockErrorCode;
  readonly lockPath: string;

  constructor(
    code: GuardDecisionLogLockErrorCode,
    message: string,
    options: { lockPath: string; cause?: unknown },
  ) {
    super(
      `${code}: ${message}`,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "GuardDecisionLogLockError";
    this.code = code;
    this.lockPath = options.lockPath;
  }
}

/** Timing and test seams for the decision-log lock. */
export interface GuardDecisionLogLockOptions {
  /** Override acquisition timeout (default `GUARD_LOG_LOCK_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Override stale threshold (default `GUARD_LOG_LOCK_STALE_MS`). */
  staleMs?: number;
  /** Override initial retry delay (default `GUARD_LOG_LOCK_RETRY_MIN_MS`). */
  retryMinMs?: number;
  /** Override maximum retry delay (default `GUARD_LOG_LOCK_RETRY_MAX_MS`). */
  retryMaxMs?: number;
  /** Injectable wall clock in epoch milliseconds (tests). */
  nowMs?: () => number;
  /** Injectable PID liveness probe (tests). */
  isPidAlive?: (pid: number) => boolean;
}

export interface GuardDecisionLogLockOwner {
  schema?: string;
  pid?: number;
  acquiredAt?: string;
  acquiredAtMs?: number;
  token?: string;
}

export interface GuardDecisionLogLockHandle {
  readonly lockPath: string;
  readonly token: string;
  /** Release the lock only if it still carries this handle's token. */
  release(): Promise<void>;
}

interface ResolvedLockOptions {
  timeoutMs: number;
  staleMs: number;
  retryMinMs: number;
  retryMaxMs: number;
  nowMs: () => number;
  isPidAlive: (pid: number) => boolean;
}

interface LockSnapshot {
  exists: boolean;
  text?: string;
  owner?: GuardDecisionLogLockOwner;
  stale: boolean;
  staleReason?: "owner_pid_dead" | "stale_age";
}

export function guardDecisionLogLockPath(logPath: string): string {
  return `${resolve(logPath)}.lock`;
}

/** Default PID liveness check: signal 0, treating EPERM as alive. */
function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function resolveLockOptions(
  opts: GuardDecisionLogLockOptions,
): ResolvedLockOptions {
  const nonNegative = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value) && value >= 0
      ? value
      : fallback;
  const retryMinMs = nonNegative(opts.retryMinMs, GUARD_LOG_LOCK_RETRY_MIN_MS);
  const retryMaxMs = Math.max(
    retryMinMs,
    nonNegative(opts.retryMaxMs, GUARD_LOG_LOCK_RETRY_MAX_MS),
  );
  return {
    timeoutMs: nonNegative(opts.timeoutMs, GUARD_LOG_LOCK_TIMEOUT_MS),
    staleMs: nonNegative(opts.staleMs, GUARD_LOG_LOCK_STALE_MS),
    retryMinMs,
    retryMaxMs,
    nowMs: opts.nowMs ?? (() => Date.now()),
    isPidAlive: opts.isPidAlive ?? defaultIsPidAlive,
  };
}

/** Parse our JSON lock payload, with plain-PID fallback for older locks. */
export function parseGuardDecisionLogLockOwner(
  text: string,
): GuardDecisionLogLockOwner | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const pid =
        typeof obj.pid === "number" &&
        Number.isInteger(obj.pid) &&
        obj.pid > 0
          ? obj.pid
          : undefined;
      let acquiredAtMs: number | undefined;
      if (
        typeof obj.acquiredAtMs === "number" &&
        Number.isFinite(obj.acquiredAtMs)
      ) {
        acquiredAtMs = obj.acquiredAtMs;
      } else if (typeof obj.acquiredAt === "string") {
        const parsedTs = Date.parse(obj.acquiredAt);
        if (Number.isFinite(parsedTs)) acquiredAtMs = parsedTs;
      } else if (
        typeof obj.acquiredAt === "number" &&
        Number.isFinite(obj.acquiredAt)
      ) {
        acquiredAtMs = obj.acquiredAt;
      }
      const token =
        typeof obj.token === "string" && obj.token.length > 0
          ? obj.token
          : undefined;
      const owner: GuardDecisionLogLockOwner = {};
      if (typeof obj.schema === "string") owner.schema = obj.schema;
      if (pid !== undefined) owner.pid = pid;
      if (typeof obj.acquiredAt === "string") owner.acquiredAt = obj.acquiredAt;
      if (acquiredAtMs !== undefined) owner.acquiredAtMs = acquiredAtMs;
      if (token !== undefined) owner.token = token;
      return owner;
    }
  } catch {
    // Fall through to the plain-PID form.
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) return { pid };
  }
  return undefined;
}

async function inspectLock(
  lockPath: string,
  cfg: ResolvedLockOptions,
): Promise<LockSnapshot> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, stale: true };
    }
    throw err;
  }
  let text: string;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, stale: true };
    }
    throw err;
  }
  const owner = parseGuardDecisionLogLockOwner(text);
  if (owner?.pid !== undefined && !cfg.isPidAlive(owner.pid)) {
    return {
      exists: true,
      text,
      owner,
      stale: true,
      staleReason: "owner_pid_dead",
    };
  }
  // Use the timestamp written in the lock when present, otherwise the file
  // mtime (malformed/empty/legacy locks). A timestamp in the future due to
  // clock skew simply delays staleness until the clock catches up.
  const basisMs = owner?.acquiredAtMs ?? info.mtimeMs;
  if (cfg.nowMs() - basisMs > cfg.staleMs) {
    return {
      exists: true,
      text,
      owner,
      stale: true,
      staleReason: "stale_age",
    };
  }
  return { exists: true, text, owner, stale: false };
}

async function reclaimStaleLock(
  lockPath: string,
  cfg: ResolvedLockOptions,
): Promise<boolean> {
  const before = await inspectLock(lockPath, cfg);
  if (!before.exists) return true;
  if (!before.stale) return false;

  // Atomically move the observed stale file out of the acquisition path. The
  // moved bytes are compared to the stale snapshot so a lock published between
  // inspection and rename is restored instead of deleted.
  const tomb = `${lockPath}.stale-${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    await rename(lockPath, tomb);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    return false;
  }

  let movedText: string | undefined;
  try {
    movedText = await readFile(tomb, "utf8");
  } catch {
    movedText = undefined;
  }
  if (movedText === before.text) {
    await rm(tomb, { force: true }).catch(() => {});
    return true;
  }

  // The lock changed between inspection and rename. Put it back without
  // overwriting a newer lock that may have appeared in the meantime.
  try {
    await link(tomb, lockPath);
  } catch {
    // EEXIST (a newer lock exists) or unsupported link: never clobber it.
  }
  await rm(tomb, { force: true }).catch(() => {});
  return false;
}

async function releaseOwnedLock(
  lockPath: string,
  token: string,
): Promise<void> {
  let text: string;
  try {
    text = await readFile(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const owner = parseGuardDecisionLogLockOwner(text);
  // Never remove a lock that does not carry the token we acquired.
  if (owner?.token !== token) return;
  try {
    await unlink(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function acquireGuardDecisionLogLock(
  logPath: string,
  opts: GuardDecisionLogLockOptions = {},
): Promise<GuardDecisionLogLockHandle> {
  const cfg = resolveLockOptions(opts);
  const lockPath = guardDecisionLogLockPath(logPath);
  await ensurePrivateDir(dirname(lockPath));

  const startedAt = cfg.nowMs();
  const deadline = startedAt + cfg.timeoutMs;
  const token = randomBytes(16).toString("hex");
  let delayMs = cfg.retryMinMs;

  for (;;) {
    const acquiredAtMs = cfg.nowMs();
    const payload =
      JSON.stringify({
        schema: GUARD_DECISION_LOG_LOCK_SCHEMA,
        pid: process.pid,
        acquiredAt: new Date(acquiredAtMs).toISOString(),
        acquiredAtMs,
        token,
      }) + "\n";
    try {
      await writeFile(lockPath, payload, { flag: "wx", mode: 0o600 });
      let released = false;
      return {
        lockPath,
        token,
        release: async () => {
          if (released) return;
          released = true;
          await releaseOwnedLock(lockPath, token);
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new GuardDecisionLogLockError(
          "guard_decision_log_lock_failed",
          `could not create lock ${lockPath} (${code ?? "unknown"})`,
          { lockPath, cause: err },
        );
      }
    }

    let snapshot: LockSnapshot;
    try {
      snapshot = await inspectLock(lockPath, cfg);
    } catch (err) {
      throw new GuardDecisionLogLockError(
        "guard_decision_log_lock_failed",
        `could not inspect lock ${lockPath}`,
        { lockPath, cause: err },
      );
    }
    if (!snapshot.exists) continue;
    if (snapshot.stale) {
      const reclaimed = await reclaimStaleLock(lockPath, cfg);
      if (reclaimed) continue;
    }

    const now = cfg.nowMs();
    if (now >= deadline) {
      const holder =
        snapshot.owner?.pid !== undefined ? ` (held by pid ${snapshot.owner.pid})` : "";
      throw new GuardDecisionLogLockError(
        "guard_decision_log_lock_timeout",
        `could not acquire ${lockPath} within ${cfg.timeoutMs}ms${holder}`,
        { lockPath },
      );
    }
    const sleepMs = Math.min(delayMs, Math.max(1, deadline - now));
    await new Promise((resolveSleep) => setTimeout(resolveSleep, sleepMs));
    delayMs = Math.min(cfg.retryMaxMs, Math.max(cfg.retryMinMs, delayMs * 2));
  }
}

/**
 * Persistent failed-login lockout.
 *
 * A normalized bucket key (`email:<NFKC-lowercased address>` or `ip:<address>`)
 * keeps a failure count inside a sliding window. Crossing the limit writes a
 * lockout deadline to SQLite (`login_lockouts`) and every later attempt is
 * refused with a 429 and `Retry-After` until that deadline passes. A successful
 * login clears the email bucket. The store is authoritative across restarts;
 * the in-memory map answers the hot path and hydrates once per key.
 *
 * Failure policy is fail closed: if the store cannot be read, the attempt is
 * refused instead of pretending no lockout exists. If it cannot be written, the
 * in-memory deadline is still enforced and the failure is logged once.
 */

import type { LoginLockoutConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";

export interface LockoutState {
  failureCount: number;
  windowStartedAtMs: number;
  lockedUntilMs: number;
}

/** Durable half of the lockout. Implementations must be synchronous. */
export interface LoginLockoutStore {
  load(bucketKey: string): LockoutState | null;
  save(bucketKey: string, state: LockoutState, updatedAt: string): void;
  clear(bucketKey: string): void;
}

export interface LockoutLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export const stderrLockoutLogger: LockoutLogger = {
  warn(message, fields) {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
    process.stderr.write(`dirgha-control-plane: login lockout: ${message}${suffix}\n`);
  },
};

export interface LockoutVerdict {
  locked: boolean;
  retryAfterSeconds: number;
  reason: "locked" | "store_unavailable" | null;
}

/**
 * Canonical email bucket key. Case, surrounding whitespace and Unicode
 * normalization are folded so `ALICE@Example.COM`, ` alice@example.com ` and an
 * NFD spelling share one budget — changing the spelling must not reset the
 * counter.
 */
export function emailLockoutKey(email: string): string {
  return `email:${email.normalize("NFKC").trim().toLowerCase()}`;
}

/** Canonical IP bucket key; IPv4-mapped IPv6 (`::ffff:127.0.0.1`) folds to IPv4. */
export function ipLockoutKey(ip: string): string {
  return `ip:${ip.trim().toLowerCase().replace(/^::ffff:/, "")}`;
}

export class LoginLockout {
  private readonly memory = new Map<string, LockoutState>();
  private readonly hydrated = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly config: LoginLockoutConfig;
  private readonly store: LoginLockoutStore | null;
  private readonly logger: LockoutLogger;

  constructor(
    config: LoginLockoutConfig,
    options: { store?: LoginLockoutStore | null; logger?: LockoutLogger } = {},
  ) {
    this.config = config;
    this.store = options.store ?? null;
    this.logger = options.logger ?? stderrLockoutLogger;
  }

  private reportOnce(phase: string, bucket: string, error: unknown): void {
    const marker = `${phase}:${bucket}`;
    if (this.reported.has(marker)) return;
    this.reported.add(marker);
    this.logger.warn(
      phase === "load"
        ? "lockout store read failed; refusing the attempt instead of granting a fresh budget"
        : "lockout state was not persisted; the in-memory lockout still applies",
      { bucket, error: error instanceof Error ? error.message : String(error) },
    );
  }

  /** Read through once per key; a failed read is reported to the caller. */
  private hydrate(bucket: string): { state: LockoutState | null; error: unknown } {
    if (this.hydrated.has(bucket)) return { state: this.memory.get(bucket) ?? null, error: null };
    if (!this.store) {
      this.hydrated.add(bucket);
      return { state: null, error: null };
    }
    try {
      const state = this.store.load(bucket);
      if (state) this.memory.set(bucket, state);
      this.hydrated.add(bucket);
      return { state, error: null };
    } catch (error) {
      // Deliberately leave the bucket un-hydrated: a later call may succeed.
      this.reportOnce("load", bucket, error);
      return { state: this.memory.get(bucket) ?? null, error };
    }
  }

  /** `true` refuses the attempt; a store read error refuses it too. */
  check(bucketKey: string, nowMs: number): LockoutVerdict {
    const { state, error } = this.hydrate(bucketKey);
    if (error) {
      return { locked: true, retryAfterSeconds: 60, reason: "store_unavailable" };
    }
    if (!state) return { locked: false, retryAfterSeconds: 0, reason: null };
    if (state.lockedUntilMs > nowMs) {
      return {
        locked: true,
        retryAfterSeconds: Math.max(1, Math.ceil((state.lockedUntilMs - nowMs) / 1000)),
        reason: "locked",
      };
    }
    if (nowMs - state.windowStartedAtMs >= this.config.windowMs) {
      // Both the window and any lockout elapsed: the row carries no signal.
      this.memory.delete(bucketKey);
      this.hydrated.add(bucketKey);
      try {
        this.store?.clear(bucketKey);
      } catch (error) {
        this.reportOnce("clear", bucketKey, error);
      }
    }
    return { locked: false, retryAfterSeconds: 0, reason: null };
  }

  /**
   * Count one failed attempt. Returns a locked verdict when this attempt crosses
   * the bucket's limit, so the caller can answer with `Retry-After` immediately.
   */
  recordFailure(bucketKey: string, limit: number, nowMs: number): LockoutVerdict {
    const { state } = this.hydrate(bucketKey);
    const freshWindow = !state || nowMs - state.windowStartedAtMs >= this.config.windowMs;
    const failureCount = freshWindow ? 1 : state.failureCount + 1;
    const windowStartedAtMs = freshWindow ? nowMs : state.windowStartedAtMs;
    const lockedUntilMs = failureCount >= limit ? nowMs + this.config.lockoutMs : 0;
    const next: LockoutState = { failureCount, windowStartedAtMs, lockedUntilMs };
    this.memory.set(bucketKey, next);
    this.hydrated.add(bucketKey);
    try {
      this.store?.save(bucketKey, next, new Date(nowMs).toISOString());
    } catch (error) {
      this.reportOnce("save", bucketKey, error);
    }
    return lockedUntilMs > nowMs
      ? {
          locked: true,
          retryAfterSeconds: Math.max(1, Math.ceil(this.config.lockoutMs / 1000)),
          reason: "locked",
        }
      : { locked: false, retryAfterSeconds: 0, reason: null };
  }

  clear(bucketKey: string): void {
    this.memory.delete(bucketKey);
    this.hydrated.delete(bucketKey);
    try {
      this.store?.clear(bucketKey);
    } catch (error) {
      this.reportOnce("clear", bucketKey, error);
    }
  }

  /**
   * Clear one bucket for an explicit administrative unlock and report whether
   * the durable store accepted the delete. The in-memory state is always
   * dropped, but a store failure returns `false` so the caller can fail the
   * unlock instead of claiming a lockout was removed while the row remains.
   */
  clearDurable(bucketKey: string): boolean {
    this.memory.delete(bucketKey);
    this.hydrated.delete(bucketKey);
    if (!this.store) return true;
    try {
      this.store.clear(bucketKey);
      return true;
    } catch (error) {
      this.reportOnce("clear", bucketKey, error);
      return false;
    }
  }
}

/** Repository-backed store; the repository owns the SQL, this is only the adapter. */
export function repositoryLoginLockoutStore(repo: Repository): LoginLockoutStore {
  return {
    load: (bucketKey) => repo.loadLoginLockout(bucketKey),
    save: (bucketKey, state, updatedAt) => repo.saveLoginLockout(bucketKey, state, updatedAt),
    clear: (bucketKey) => repo.clearLoginLockout(bucketKey),
  };
}

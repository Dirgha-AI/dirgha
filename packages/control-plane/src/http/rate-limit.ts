/**
 * Sliding-window rate limiting.
 *
 * `SlidingWindowLimiter` keeps the same window semantics it always had — a hit
 * counts while `now - hit < windowMs`. With no store it is purely in-process.
 * With a `RateLimitStore` it is write-through: the in-memory map answers the
 * hot path, the first touch of a bucket hydrates the window from the store
 * (so a restart does not hand out a fresh budget), and every accepted attempt
 * is persisted before the request proceeds.
 *
 * Failure policy is fail closed in the only sense that matters here: if the
 * store cannot be read or written, the in-memory counter still enforces the
 * limit and the error is reported. A store outage must never turn a limited
 * endpoint into an unlimited one.
 */

import type { Repository } from "../db/repository.ts";

/** Durable half of the limiter. Implementations must be synchronous. */
export interface RateLimitStore {
  /** Persisted attempts for a namespaced bucket at or after `sinceMs`. */
  load(bucketKey: string, sinceMs: number): number[];
  /** Persist one accepted attempt. Throwing is reported, never fatal. */
  record(bucketKey: string, hitAtMs: number, expiresAtMs: number): void;
}

export interface RateLimitLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

/** Default logger: one honest line on stderr, no secrets and no request bodies. */
export const stderrRateLimitLogger: RateLimitLogger = {
  warn(message, fields) {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
    process.stderr.write(`dirgha-control-plane: rate limit: ${message}${suffix}\n`);
  },
};

export interface SlidingWindowLimiterOptions {
  /** Namespace for persisted buckets, e.g. `leads.submit` or `auth.oidc`. */
  bucket?: string;
  store?: RateLimitStore | null;
  logger?: RateLimitLogger;
}

/**
 * Merge two hit lists without losing multiplicity: two attempts made in the
 * same millisecond are two hits, and a `Set` would collapse them into one and
 * hand the caller a free attempt after a restart. Each timestamp keeps the
 * larger count of either side, so a hit that is both local and persisted is
 * still counted once.
 */
function mergeHits(a: number[], b: number[]): number[] {
  if (b.length === 0) return a;
  const remaining = new Map<number, number>();
  for (const at of b) remaining.set(at, (remaining.get(at) ?? 0) + 1);
  const merged: number[] = [];
  for (const at of a) {
    const left = remaining.get(at) ?? 0;
    if (left > 0) remaining.set(at, left - 1);
    merged.push(at);
  }
  for (const [at, count] of remaining) {
    for (let index = 0; index < count; index += 1) merged.push(at);
  }
  return merged.sort((left, right) => left - right);
}

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly hydrated = new Set<string>();
  private readonly reported = new Set<string>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly prefix: string;
  private readonly store: RateLimitStore | null;
  private readonly logger: RateLimitLogger;

  constructor(limit: number, windowMs: number, options: SlidingWindowLimiterOptions = {}) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.prefix = options.bucket?.trim() ?? "";
    this.store = options.store ?? null;
    this.logger = options.logger ?? stderrRateLimitLogger;
  }

  private bucketFor(key: string): string {
    return this.prefix ? `${this.prefix}:${key}` : key;
  }

  /** Log a store failure once per bucket and phase, so an outage cannot flood the log. */
  private reportOnce(phase: string, bucket: string, error: unknown): void {
    const marker = `${phase}:${bucket}`;
    if (this.reported.has(marker)) return;
    this.reported.add(marker);
    this.logger.warn(
      phase === "load"
        ? "rate-limit store read failed; enforcing the in-memory limit only"
        : "rate-limit attempt was not persisted; the in-memory limit still applies",
      { bucket, error: error instanceof Error ? error.message : String(error) },
    );
  }

  /** Record an attempt; `false` means the key has spent its budget for the window. */
  take(key: string, nowMs: number): boolean {
    const bucket = this.bucketFor(key);
    let recent = (this.hits.get(bucket) ?? []).filter((at) => nowMs - at < this.windowMs);

    if (this.store && !this.hydrated.has(bucket)) {
      try {
        recent = mergeHits(recent, this.store.load(bucket, nowMs - this.windowMs));
        this.hydrated.add(bucket);
      } catch (error) {
        // Deliberately leave the bucket un-hydrated: a later call may succeed.
        this.reportOnce("load", bucket, error);
      }
    }

    if (recent.length >= this.limit) {
      this.hits.set(bucket, recent);
      return false;
    }

    recent.push(nowMs);
    this.hits.set(bucket, recent);
    if (this.store) {
      try {
        this.store.record(bucket, nowMs, nowMs + this.windowMs);
      } catch (error) {
        this.reportOnce("record", bucket, error);
      }
    }
    return true;
  }

  forget(key: string): void {
    const bucket = this.bucketFor(key);
    this.hits.delete(bucket);
    this.hydrated.delete(bucket);
  }
}

/** Repository-backed store; the repository owns the SQL, this is only the adapter. */
export function repositoryRateLimitStore(repo: Repository): RateLimitStore {
  return {
    load: (bucketKey, sinceMs) => repo.loadRateLimitHits(bucketKey, sinceMs),
    record: (bucketKey, hitAtMs, expiresAtMs) => repo.recordRateLimitHit(bucketKey, hitAtMs, expiresAtMs),
  };
}

export interface RateLimitConfigView {
  repo: Repository;
  config: { rateLimit?: { persist?: boolean } };
}

/**
 * Build a limiter for a route slice. Persistence is on unless the deployment
 * explicitly sets `rateLimit.persist: false`; the in-memory limit is always
 * armed either way.
 */
export function limiterFor(
  view: RateLimitConfigView,
  bucket: string,
  limit: number,
  windowMs: number,
  logger: RateLimitLogger = stderrRateLimitLogger,
): SlidingWindowLimiter {
  const persist = view.config.rateLimit?.persist !== false;
  return new SlidingWindowLimiter(limit, windowMs, {
    bucket,
    store: persist ? repositoryRateLimitStore(view.repo) : null,
    logger,
  });
}

/**
 * Durable offline outbox.
 *
 * Enqueue persists an intent (prompt, approval decision, anything HTTP) with
 * an idempotency key, a request hash and a TTL. `drain()` replays the queue in
 * FIFO order when online:
 *
 * - duplicates are never sent twice (same idempotency key, or identical
 *   content while a copy is still pending/failed/conflicting),
 * - transient failures back off exponentially with a cap and stop the drain
 *   so ordering is preserved,
 * - expired items are dropped instead of sent late,
 * - 409 responses park the item for the conflict UI,
 * - other 4xx responses are surfaced as permanent failures.
 */

import { alwaysOnline, createBrowserConnectivity, type Connectivity } from "./connectivity";
import { extractServerVersion, type ConflictActionId } from "./conflict";
import { createIdempotencyKey, requestFingerprint } from "./hash";
import { backoffDelay, classifyStatus, DEFAULT_BACKOFF, type BackoffOptions } from "./retry";
import { createDefaultOutboxStorage, type OutboxStorage } from "./storage";
import type {
  OutboxEnqueueRequest,
  OutboxHttpResponse,
  OutboxItem,
  OutboxItemState,
  OutboxSendRequest,
  OutboxTransport,
} from "./types";

export const DEFAULT_OUTBOX_TTL_MS = 24 * 60 * 60 * 1_000;
/** Approval decisions expire sooner by default; pass the server TTL when known. */
export const DEFAULT_TTL_BY_KIND: Readonly<Record<string, number>> = {
  approval: 60 * 60 * 1_000,
};
export const DEFAULT_ACK_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_MAX_ATTEMPTS = 10;

export type OutboxEvent =
  | { type: "enqueued"; item: OutboxItem }
  | { type: "deduped"; item: OutboxItem; reason: "idempotency-key" | "request-hash" }
  | { type: "acked"; item: OutboxItem }
  | { type: "conflict"; item: OutboxItem }
  | { type: "failed"; item: OutboxItem; permanent: boolean }
  | { type: "retry"; item: OutboxItem; delayMs: number }
  | { type: "expired"; item: OutboxItem }
  | { type: "requeued"; item: OutboxItem; reason: "manual-retry" | "conflict" }
  | { type: "conflict-resolved"; item: OutboxItem; resolution: ConflictActionId }
  | { type: "discarded"; item: OutboxItem }
  | { type: "error"; error: string };

export interface OutboxOptions {
  transport: OutboxTransport;
  /** Defaults to IndexedDB when available, in-memory otherwise. */
  storage?: OutboxStorage;
  /** Defaults to browser events when available, otherwise always online. */
  connectivity?: Connectivity;
  now?: () => number;
  createIdempotencyKey?: () => string;
  defaultTtlMs?: number;
  ttlByKind?: Readonly<Record<string, number>>;
  backoff?: Partial<BackoffOptions>;
  /** How long acknowledged items stay as a duplicate ledger. */
  ackRetentionMs?: number;
  maxAttempts?: number;
  onEvent?: (event: OutboxEvent) => void;
}

export type EnqueueStatus = "queued" | "duplicate" | "expired";

export interface EnqueueResult {
  status: EnqueueStatus;
  item?: OutboxItem;
  duplicateOf?: OutboxItem;
  reason?: "idempotency-key" | "request-hash";
}

export type DrainStopReason = "none" | "offline" | "backoff" | "retry";

export interface DrainResult {
  offline: boolean;
  attempted: number;
  acked: number;
  conflicts: number;
  failed: number;
  retried: number;
  expired: number;
  deduped: number;
  skipped: number;
  stoppedOn: DrainStopReason;
}

export interface PruneResult {
  expired: number;
  acked: number;
}

export interface ConflictResolutionResult {
  resolution: ConflictActionId;
  resolved: boolean;
  removed?: boolean;
  requeued?: boolean;
  item?: OutboxItem;
}

export interface OutboxStats {
  queued: number;
  sending: number;
  conflict: number;
  failed: number;
  acked: number;
  total: number;
}

function cloneItem(item: OutboxItem): OutboxItem {
  const structured = (globalThis as { structuredClone?: <T>(value: T) => T }).structuredClone;
  if (typeof structured === "function") return structured(item);
  return JSON.parse(JSON.stringify(item)) as OutboxItem;
}

function sortBySeq(items: OutboxItem[]): OutboxItem[] {
  return [...items].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseError(response: OutboxHttpResponse): string {
  const body = response.body;
  if (typeof body === "string" && body !== "") return body;
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    for (const key of ["message", "error", "detail"]) {
      if (typeof record[key] === "string") return record[key] as string;
    }
  }
  return `HTTP ${response.status}`;
}

function toSendRequest(item: OutboxItem): OutboxSendRequest {
  return {
    itemId: item.id,
    idempotencyKey: item.idempotencyKey,
    requestHash: item.requestHash,
    kind: item.kind,
    method: item.method,
    url: item.url,
    body: item.body,
    baseVersion: item.baseVersion,
    attempt: item.attempts,
  };
}

function emptyDrainResult(): DrainResult {
  return {
    offline: false,
    attempted: 0,
    acked: 0,
    conflicts: 0,
    failed: 0,
    retried: 0,
    expired: 0,
    deduped: 0,
    skipped: 0,
    stoppedOn: "none",
  };
}

export class Outbox {
  private readonly transport: OutboxTransport;
  private readonly connectivity: Connectivity;
  private readonly now: () => number;
  private readonly newKey: () => string;
  private readonly defaultTtlMs: number;
  private readonly ttlByKind: Readonly<Record<string, number>>;
  private readonly backoffOptions: BackoffOptions;
  private readonly ackRetentionMs: number;
  private readonly maxAttempts: number;
  private readonly onEvent?: (event: OutboxEvent) => void;
  private readonly storagePromise: Promise<OutboxStorage>;
  private activeDrain?: Promise<DrainResult>;
  private stopSubscription?: () => void;

  constructor(options: OutboxOptions) {
    this.transport = options.transport;
    this.storagePromise = options.storage
      ? Promise.resolve(options.storage)
      : createDefaultOutboxStorage();
    this.connectivity =
      options.connectivity ??
      createBrowserConnectivity() ??
      alwaysOnline;
    this.now = options.now ?? (() => Date.now());
    this.newKey = options.createIdempotencyKey ?? createIdempotencyKey;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_OUTBOX_TTL_MS;
    this.ttlByKind = options.ttlByKind ?? DEFAULT_TTL_BY_KIND;
    this.backoffOptions = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.ackRetentionMs = options.ackRetentionMs ?? DEFAULT_ACK_RETENTION_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.onEvent = options.onEvent;
  }

  private storage(): Promise<OutboxStorage> {
    return this.storagePromise;
  }

  private emit(event: OutboxEvent): void {
    this.onEvent?.(event);
  }

  /**
   * Persists the request. Reusing an idempotency key always returns the
   * existing item; identical content returns the pending/failed/conflict copy.
   * Enqueue never sends: call `drain()` (or `start()`).
   */
  async enqueue(request: OutboxEnqueueRequest): Promise<EnqueueResult> {
    const now = this.now();
    const kind = request.kind ?? "generic";
    const ttlMs = request.ttlMs ?? this.ttlByKind[kind] ?? this.defaultTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return { status: "expired" };
    const storage = await this.storage();
    const items = await storage.getAll();
    const idempotencyKey = request.idempotencyKey ?? this.newKey();
    const requestHash = requestFingerprint(request);

    const sameKey = items.find((item) => item.idempotencyKey === idempotencyKey);
    if (sameKey) {
      const snapshot = cloneItem(sameKey);
      this.emit({ type: "deduped", item: snapshot, reason: "idempotency-key" });
      return { status: "duplicate", item: snapshot, duplicateOf: snapshot, reason: "idempotency-key" };
    }
    const sameContent = items.find(
      (item) => item.requestHash === requestHash && item.state !== "acked",
    );
    if (sameContent) {
      const snapshot = cloneItem(sameContent);
      this.emit({ type: "deduped", item: snapshot, reason: "request-hash" });
      return { status: "duplicate", item: snapshot, duplicateOf: snapshot, reason: "request-hash" };
    }

    const seq = items.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
    const item: OutboxItem = {
      id: `ob_${seq.toString(36)}_${idempotencyKey}`,
      idempotencyKey,
      requestHash,
      kind,
      method: request.method,
      url: request.url,
      body: request.body,
      baseVersion: request.baseVersion,
      seq,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + ttlMs,
      attempts: 0,
      nextAttemptAt: now,
      state: "queued",
    };
    await storage.put(item);
    const snapshot = cloneItem(item);
    this.emit({ type: "enqueued", item: snapshot });
    return { status: "queued", item: snapshot };
  }

  /** Replays the queue. Concurrent calls share the in-flight run. */
  drain(): Promise<DrainResult> {
    if (this.activeDrain) return this.activeDrain;
    const run = this.runDrain().finally(() => {
      if (this.activeDrain === run) this.activeDrain = undefined;
    });
    this.activeDrain = run;
    return run;
  }

  private async runDrain(): Promise<DrainResult> {
    const result = emptyDrainResult();
    if (!this.connectivity.isOnline()) {
      result.offline = true;
      result.stoppedOn = "offline";
      return result;
    }
    const storage = await this.storage();
    const pruned = await this.pruneStorage(storage);
    result.expired += pruned.expired;

    const items = sortBySeq(await storage.getAll());
    const ackedKeys = new Set(
      items.filter((item) => item.state === "acked").map((item) => item.idempotencyKey),
    );
    const seenKeys = new Set<string>();

    drain: for (const item of items) {
      if (item.state !== "queued" && item.state !== "sending") continue;
      if (!this.connectivity.isOnline()) {
        result.offline = true;
        result.stoppedOn = "offline";
        break;
      }
      const now = this.now();
      if (item.expiresAt <= now) {
        await this.expireItem(storage, item, result);
        continue;
      }
      if (item.nextAttemptAt > now) {
        result.skipped += 1;
        result.stoppedOn = "backoff";
        break;
      }
      if (seenKeys.has(item.idempotencyKey) || ackedKeys.has(item.idempotencyKey)) {
        item.state = "acked";
        item.updatedAt = now;
        await storage.put(item);
        result.deduped += 1;
        this.emit({ type: "deduped", item: cloneItem(item), reason: "idempotency-key" });
        continue;
      }
      if (item.attempts >= this.maxAttempts) {
        item.state = "failed";
        item.updatedAt = now;
        item.lastError = `Retry budget exhausted after ${item.attempts} attempts`;
        await storage.put(item);
        result.failed += 1;
        this.emit({ type: "failed", item: cloneItem(item), permanent: true });
        continue;
      }

      seenKeys.add(item.idempotencyKey);
      item.state = "sending";
      item.attempts += 1;
      item.updatedAt = now;
      await storage.put(item);
      result.attempted += 1;

      let response: OutboxHttpResponse;
      try {
        response = await this.transport.send(toSendRequest(item));
      } catch (error) {
        await this.scheduleRetry(storage, item, undefined, errorMessage(error), result);
        result.stoppedOn = "retry";
        break;
      }

      item.lastStatus = response.status;
      item.updatedAt = this.now();
      const outcome = classifyStatus(response.status);
      if (outcome === "acked") {
        item.state = "acked";
        await storage.put(item);
        result.acked += 1;
        this.emit({ type: "acked", item: cloneItem(item) });
      } else if (outcome === "conflict") {
        item.state = "conflict";
        item.serverResponse = response.body;
        item.lastError = undefined;
        await storage.put(item);
        result.conflicts += 1;
        this.emit({ type: "conflict", item: cloneItem(item) });
      } else if (outcome === "failed") {
        item.state = "failed";
        item.lastError = responseError(response);
        await storage.put(item);
        result.failed += 1;
        this.emit({ type: "failed", item: cloneItem(item), permanent: true });
      } else {
        await this.scheduleRetry(storage, item, response, responseError(response), result);
        result.stoppedOn = "retry";
        break drain;
      }
    }
    return result;
  }

  private async scheduleRetry(
    storage: OutboxStorage,
    item: OutboxItem,
    response: OutboxHttpResponse | undefined,
    message: string,
    result: DrainResult,
  ): Promise<void> {
    const backoff = backoffDelay(item.attempts, this.backoffOptions);
    const delay =
      response?.retryAfterMs !== undefined
        ? Math.min(this.backoffOptions.maxMs, Math.max(0, response.retryAfterMs))
        : backoff;
    const now = this.now();
    item.state = "queued";
    item.lastError = message;
    item.nextAttemptAt = now + delay;
    item.updatedAt = now;
    await storage.put(item);
    result.retried += 1;
    this.emit({ type: "retry", item: cloneItem(item), delayMs: delay });
  }

  private async expireItem(
    storage: OutboxStorage,
    item: OutboxItem,
    result: DrainResult,
  ): Promise<void> {
    await storage.delete(item.id);
    result.expired += 1;
    this.emit({ type: "expired", item: cloneItem(item) });
  }

  private async pruneStorage(storage: OutboxStorage): Promise<PruneResult> {
    const now = this.now();
    const pruned: PruneResult = { expired: 0, acked: 0 };
    for (const item of await storage.getAll()) {
      if (item.state === "acked") {
        if (now - item.updatedAt >= this.ackRetentionMs) {
          await storage.delete(item.id);
          pruned.acked += 1;
        }
        continue;
      }
      if (item.expiresAt <= now) {
        await storage.delete(item.id);
        pruned.expired += 1;
        this.emit({ type: "expired", item: cloneItem(item) });
      }
    }
    return pruned;
  }

  /** Drops expired pending items and stale acknowledged ledger entries. */
  async prune(): Promise<PruneResult> {
    return this.pruneStorage(await this.storage());
  }

  /** Resolves a 409: keep the local intent, retry it, or discard it. */
  async resolveConflict(
    id: string,
    resolution: ConflictActionId,
    options: { serverVersion?: string | number } = {},
  ): Promise<ConflictResolutionResult> {
    const storage = await this.storage();
    const item = await storage.get(id);
    if (!item || item.state !== "conflict") return { resolution, resolved: false };
    if (resolution === "discard") {
      await storage.delete(id);
      this.emit({ type: "discarded", item: cloneItem(item) });
      return { resolution, resolved: true, removed: true };
    }
    const now = this.now();
    if (resolution === "keep") {
      const version =
        options.serverVersion ?? extractServerVersion(item.serverResponse) ?? item.baseVersion;
      if (version !== undefined) item.baseVersion = version;
    }
    // A resolved conflict is a new attempt: a fresh key avoids the server
    // replaying its cached 409 for the old one.
    item.idempotencyKey = this.newKey();
    item.requestHash = requestFingerprint(item);
    item.state = "queued";
    item.attempts = 0;
    item.nextAttemptAt = now;
    item.updatedAt = now;
    item.lastError = undefined;
    item.lastStatus = undefined;
    item.serverResponse = undefined;
    await storage.put(item);
    const snapshot = cloneItem(item);
    this.emit({ type: "conflict-resolved", item: snapshot, resolution });
    return { resolution, resolved: true, requeued: true, item: snapshot };
  }

  /** Manually requeues a failed (or conflicting) item with a fresh key. */
  async retry(id: string): Promise<boolean> {
    const storage = await this.storage();
    const item = await storage.get(id);
    if (!item || (item.state !== "failed" && item.state !== "conflict")) return false;
    const now = this.now();
    item.idempotencyKey = this.newKey();
    item.state = "queued";
    item.attempts = 0;
    item.nextAttemptAt = now;
    item.updatedAt = now;
    item.lastError = undefined;
    item.lastStatus = undefined;
    item.serverResponse = undefined;
    await storage.put(item);
    this.emit({ type: "requeued", item: cloneItem(item), reason: "manual-retry" });
    return true;
  }

  /** Removes an item in any state. */
  async discard(id: string): Promise<boolean> {
    const storage = await this.storage();
    const item = await storage.get(id);
    if (!item) return false;
    await storage.delete(id);
    this.emit({ type: "discarded", item: cloneItem(item) });
    return true;
  }

  /** All items (optionally filtered), oldest first. */
  async list(state?: OutboxItemState | readonly OutboxItemState[]): Promise<OutboxItem[]> {
    const states =
      state === undefined ? undefined : typeof state === "string" ? [state] : state;
    const items = sortBySeq(await (await this.storage()).getAll());
    return (states ? items.filter((item) => states.includes(item.state)) : items).map(cloneItem);
  }

  pending(): Promise<OutboxItem[]> {
    return this.list(["queued", "sending"]);
  }

  conflicts(): Promise<OutboxItem[]> {
    return this.list("conflict");
  }

  failed(): Promise<OutboxItem[]> {
    return this.list("failed");
  }

  async stats(): Promise<OutboxStats> {
    const stats: OutboxStats = { queued: 0, sending: 0, conflict: 0, failed: 0, acked: 0, total: 0 };
    for (const item of await (await this.storage()).getAll()) {
      stats.total += 1;
      if (item.state === "queued") stats.queued += 1;
      else if (item.state === "sending") stats.sending += 1;
      else if (item.state === "conflict") stats.conflict += 1;
      else if (item.state === "failed") stats.failed += 1;
      else if (item.state === "acked") stats.acked += 1;
    }
    return stats;
  }

  /**
   * Subscribes to connectivity and drains on reconnect/resume. Returns a
   * stop function; repeated calls are idempotent.
   */
  start(): () => void {
    if (!this.stopSubscription) {
      const unsubscribe = this.connectivity.subscribe?.((online) => {
        if (online) void this.drain().catch((error) => this.emit({ type: "error", error: errorMessage(error) }));
      });
      this.stopSubscription = () => {
        unsubscribe?.();
        this.stopSubscription = undefined;
      };
    }
    if (this.connectivity.isOnline()) {
      void this.drain().catch((error) => this.emit({ type: "error", error: errorMessage(error) }));
    }
    return () => this.stop();
  }

  stop(): void {
    this.stopSubscription?.();
  }
}

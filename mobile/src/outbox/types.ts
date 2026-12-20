/**
 * Core shapes for the mobile offline outbox.
 *
 * The outbox is a durable FIFO queue for requests (prompts, approval
 * decisions) that were created while the device was offline or the network
 * was unreachable. Each item carries an idempotency key and a request hash so
 * a replay can never apply the same intent twice, a TTL so stale intents are
 * dropped instead of sent late, and a small state machine that the UI reads.
 */

/** Logical class of queued work. Open union so callers can add their own. */
export type OutboxItemKind = "prompt" | "approval" | "generic" | (string & {});

/**
 * Lifecycle of one outbox item.
 *
 * - `queued`   waiting for its turn (also the state while backing off)
 * - `sending`  handed to the transport; persisted first so a crash resumes it
 * - `conflict` the server answered 409; the user must keep, retry or discard
 * - `failed`   a permanent (4xx) failure or an exhausted retry budget
 * - `acked`    accepted by the server; kept briefly as a duplicate ledger
 */
export type OutboxItemState = "queued" | "sending" | "conflict" | "failed" | "acked";

/** A request to add to the queue. */
export interface OutboxEnqueueRequest {
  method: string;
  url: string;
  body?: unknown;
  /** Defaults to `generic`. */
  kind?: OutboxItemKind;
  /** Server version the request was based on (optimistic concurrency). */
  baseVersion?: string | number;
  /** Overrides the per-kind/default TTL. */
  ttlMs?: number;
  /** Overrides generated key. Reusing a key never enqueues twice. */
  idempotencyKey?: string;
}

/** One persisted queue entry. */
export interface OutboxItem {
  id: string;
  idempotencyKey: string;
  /** Stable hash of method + url + body + baseVersion. */
  requestHash: string;
  kind: OutboxItemKind;
  method: string;
  url: string;
  body?: unknown;
  baseVersion?: string | number;
  /** Monotonic enqueue order; replay is FIFO by this field. */
  seq: number;
  createdAt: number;
  updatedAt: number;
  /** `createdAt + ttlMs`; at or after this instant the item is dropped. */
  expiresAt: number;
  attempts: number;
  /** Earliest instant of the next attempt (exponential backoff). */
  nextAttemptAt: number;
  state: OutboxItemState;
  lastStatus?: number;
  lastError?: string;
  /** Last 409 body, rendered by the conflict UI. */
  serverResponse?: unknown;
}

/** What the transport receives for one attempt. */
export interface OutboxSendRequest {
  itemId: string;
  idempotencyKey: string;
  requestHash: string;
  kind: OutboxItemKind;
  method: string;
  url: string;
  body?: unknown;
  baseVersion?: string | number;
  /** 1-based attempt number. */
  attempt: number;
}

/** Transport-level response; only the fields the outbox reasons about. */
export interface OutboxHttpResponse {
  status: number;
  body?: unknown;
  /** Server hint (Retry-After) in milliseconds. */
  retryAfterMs?: number;
}

/** Sends one item. May throw for network errors. */
export interface OutboxTransport {
  send(request: OutboxSendRequest): Promise<OutboxHttpResponse>;
}

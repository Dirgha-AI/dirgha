/**
 * Offline outgoing message queue for the minimal Capacitor web shell.
 *
 * Messages written while offline get a client-generated id and are persisted
 * to a versioned, size-capped localStorage record. On reconnect they replay
 * one at a time in order with bounded exponential backoff; ids are recorded
 * in a sent ledger and items are persisted as `sending` before the transport
 * is called, so a retry, reconnect or restart cannot send the same id twice.
 * Users can edit, cancel or retry messages, and the UI reads pending/failed
 * state through `getViewState()` and accessible DOM rendering.
 */

export const OUTBOUND_QUEUE_STORAGE_KEY = "dirgha.mobile.outbound";
export const OUTBOUND_QUEUE_SCHEMA_VERSION = 1;
export const DEFAULT_QUEUE_MAX_BYTES = 256 * 1024;
export const DEFAULT_QUEUE_MAX_ITEMS = 200;
export const DEFAULT_MESSAGE_MAX_BYTES = 16 * 1024;
export const DEFAULT_RETRY_BASE_MS = 1_000;
export const DEFAULT_RETRY_FACTOR = 2;
export const DEFAULT_RETRY_MAX_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const MAX_SENT_LEDGER = 200;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type OutboundMessageState = "pending" | "sending" | "failed";

export interface OutboundMessage {
  id: string;
  sessionId: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: OutboundMessageState;
  lastError?: string;
  lastStatus?: number;
}

export interface OutboundQueueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OutboundConnectivity {
  isOnline(): boolean;
  subscribe?(listener: (online: boolean) => void): () => void;
}

export interface OutboundQueueScheduler {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface OutboundTransport {
  send(message: OutboundMessage): Promise<{ status: number }>;
}

export interface OutboundQueueOptions {
  transport: OutboundTransport;
  storage?: OutboundQueueStorage | null;
  storageKey?: string;
  connectivity?: OutboundConnectivity;
  scheduler?: OutboundQueueScheduler;
  now?: () => number;
  createId?: () => string;
  maxBytes?: number;
  maxItems?: number;
  maxMessageBytes?: number;
  retryBaseMs?: number;
  retryFactor?: number;
  retryMaxMs?: number;
  maxAttempts?: number;
}

export type QueueErrorCode =
  | "invalid-message"
  | "invalid-id"
  | "message-too-large"
  | "duplicate-id"
  | "queue-full"
  | "queue-read-only"
  | "storage-unavailable"
  | "in-flight"
  | "not-found";

export interface QueueFailure {
  status: "rejected";
  code: QueueErrorCode;
  message: string;
}

export type EnqueueResult =
  | { status: "queued"; item: OutboundMessage }
  | { status: "duplicate"; item: OutboundMessage }
  | QueueFailure;

export type QueueMutationResult =
  | { status: "edited"; item: OutboundMessage }
  | { status: "queued"; item: OutboundMessage }
  | { status: "cancelled"; id: string }
  | QueueFailure;

export interface OutboundDrainResult {
  offline: boolean;
  attempted: number;
  sent: number;
  failed: number;
  retried: number;
  skipped: number;
  stoppedOn: "none" | "offline" | "retry" | "storage" | "blocked";
}

export interface OutboundQueueViewState {
  pending: OutboundMessage[];
  sending: OutboundMessage[];
  failed: OutboundMessage[];
  online: boolean;
  error?: string;
}

interface PersistedQueueV1 {
  version: 1;
  items: OutboundMessage[];
  sentIds: string[];
}

interface LoadedQueue {
  items: OutboundMessage[];
  sentIds: string[];
  error?: string;
  blocked: boolean;
}

function byteLength(text: string): number {
  const encoder = (globalThis as { TextEncoder?: new () => { encode(value: string): Uint8Array } })
    .TextEncoder;
  if (typeof encoder === "function") return new encoder().encode(text).length;
  const buffer = (globalThis as { Buffer?: { byteLength(value: string): number } }).Buffer;
  if (buffer && typeof buffer.byteLength === "function") return buffer.byteLength(text);
  return text.length;
}

function cloneMessage(message: OutboundMessage): OutboundMessage {
  return { ...message };
}

export function createMemoryQueueStorage(): OutboundQueueStorage {
  const data = new Map<string, string>();
  return {
    getItem(key) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

function defaultStorage(): OutboundQueueStorage | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    /* access can throw in locked-down WebViews; fall through to memory */
  }
  return null;
}

const defaultScheduler: OutboundQueueScheduler = {
  setTimeout(handler, ms) {
    return globalThis.setTimeout(handler, ms);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function defaultCreateId(now: () => number): string {
  const cryptoObject = globalThis.crypto as Crypto | undefined;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  const random = Math.random().toString(36).slice(2, 10);
  return `msg-${now().toString(36)}-${random}`;
}

function classifyStatus(status: number): "acked" | "retry" | "failed" {
  if (status >= 200 && status < 300) return "acked";
  if (status === 408 || status === 425 || status === 429) return "retry";
  if (status >= 500 && status < 600) return "retry";
  return "failed";
}

function isOutboundMessage(value: unknown): value is OutboundMessage {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !ID_PATTERN.test(item.id)) return false;
  if (typeof item.sessionId !== "string" || !SESSION_PATTERN.test(item.sessionId)) return false;
  if (typeof item.body !== "string" || item.body.trim() === "") return false;
  if (item.state !== "pending" && item.state !== "sending" && item.state !== "failed") return false;
  for (const field of ["createdAt", "updatedAt", "attempts", "nextAttemptAt"] as const) {
    if (typeof item[field] !== "number" || !Number.isFinite(item[field])) return false;
  }
  if ((item.attempts as number) < 0) return false;
  if (item.lastError !== undefined && typeof item.lastError !== "string") return false;
  if (item.lastStatus !== undefined && typeof item.lastStatus !== "number") return false;
  return true;
}

function emptyDrainResult(offline: boolean): OutboundDrainResult {
  return {
    offline,
    attempted: 0,
    sent: 0,
    failed: 0,
    retried: 0,
    skipped: 0,
    stoppedOn: offline ? "offline" : "none",
  };
}

export class OfflineOutboundQueue {
  private readonly transport: OutboundTransport;
  private readonly storage: OutboundQueueStorage;
  private readonly storageKey: string;
  private readonly connectivity: OutboundConnectivity;
  private readonly scheduler: OutboundQueueScheduler;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxBytes: number;
  private readonly maxItems: number;
  private readonly maxMessageBytes: number;
  private readonly retryBaseMs: number;
  private readonly retryFactor: number;
  private readonly retryMaxMs: number;
  private readonly maxAttempts: number;

  private items: OutboundMessage[] = [];
  private sentIds: string[] = [];
  private storageError: string | undefined;
  private blocked = false;
  private online: boolean;
  private started = false;
  private unsubscribeConnectivity: (() => void) | undefined;
  private retryTimer: unknown;
  private drainPromise: Promise<OutboundDrainResult> | undefined;
  private readonly listeners = new Set<(state: OutboundQueueViewState) => void>();

  constructor(options: OutboundQueueOptions) {
    this.transport = options.transport;
    const fallback = createMemoryQueueStorage();
    const resolvedStorage = options.storage === undefined ? defaultStorage() : options.storage;
    this.storage = resolvedStorage ?? fallback;
    if (options.storage === undefined && !resolvedStorage) {
      this.storageError = "Device storage is unavailable; queued messages will be lost on close.";
    }
    this.storageKey = options.storageKey ?? OUTBOUND_QUEUE_STORAGE_KEY;
    this.connectivity = options.connectivity ?? { isOnline: () => true };
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.now = options.now ?? (() => Date.now());
    this.newId = options.createId ?? (() => defaultCreateId(this.now));
    this.maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_QUEUE_MAX_BYTES);
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_QUEUE_MAX_ITEMS);
    this.maxMessageBytes = Math.max(1, options.maxMessageBytes ?? DEFAULT_MESSAGE_MAX_BYTES);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
    this.retryFactor = Math.max(1, options.retryFactor ?? DEFAULT_RETRY_FACTOR);
    this.retryMaxMs = Math.max(0, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.online = this.safeIsOnline();
    this.load();
  }

  private safeIsOnline(): boolean {
    try {
      return Boolean(this.connectivity.isOnline());
    } catch {
      return false;
    }
  }

  private load(): void {
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      this.storageError = "Saved queue could not be read.";
      this.blocked = true;
      return;
    }
    if (raw === null || raw === "") return;
    if (byteLength(raw) > this.maxBytes) {
      this.storageError = "Saved queue is larger than the size limit.";
      this.blocked = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.storageError = "Saved queue is corrupted and was not loaded.";
      this.blocked = true;
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.storageError = "Saved queue has an unexpected format.";
      this.blocked = true;
      return;
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== OUTBOUND_QUEUE_SCHEMA_VERSION) {
      this.storageError = "Saved queue uses an unsupported version.";
      this.blocked = true;
      return;
    }
    if (!Array.isArray(record.items) || !Array.isArray(record.sentIds)) {
      this.storageError = "Saved queue is missing its items.";
      this.blocked = true;
      return;
    }
    const sentIds: string[] = [];
    for (const id of record.sentIds) {
      if (typeof id === "string" && ID_PATTERN.test(id) && !sentIds.includes(id)) {
        sentIds.push(id);
      }
    }
    const seenIds = new Set<string>();
    const items: OutboundMessage[] = [];
    let normalized = false;
    for (const candidate of record.items) {
      if (!isOutboundMessage(candidate)) {
        normalized = true;
        continue;
      }
      if (seenIds.has(candidate.id) || sentIds.includes(candidate.id)) {
        normalized = true;
        continue;
      }
      seenIds.add(candidate.id);
      const item = cloneMessage(candidate);
      if (item.state === "sending") {
        // The app stopped mid-send; delivery is unknown. Park it for an
        // explicit user retry rather than risking a duplicate automatic send.
        item.state = "failed";
        item.lastError = "Delivery status unknown after restart; not resent automatically.";
        normalized = true;
      }
      items.push(item);
    }
    this.items = items;
    this.sentIds = sentIds.slice(-MAX_SENT_LEDGER);
    if (normalized) {
      const serialized = this.serialize(this.items, this.sentIds);
      if (serialized !== null) {
        try {
          this.storage.setItem(this.storageKey, serialized);
        } catch {
          this.storageError = "Normalised queue could not be saved.";
        }
      }
    }
  }

  private serialize(items: OutboundMessage[], sentIds: string[]): string | null {
    const payload: PersistedQueueV1 = {
      version: OUTBOUND_QUEUE_SCHEMA_VERSION,
      items,
      sentIds,
    };
    const serialized = JSON.stringify(payload);
    if (byteLength(serialized) > this.maxBytes) return null;
    return serialized;
  }

  private failure(code: QueueErrorCode, message: string): QueueFailure {
    return { status: "rejected", code, message };
  }

  private commit(nextItems: OutboundMessage[], nextSentIds: string[]): QueueFailure | null {
    if (this.blocked) {
      return this.failure("queue-read-only", "The saved queue could not be read safely.");
    }
    if (nextItems.length > this.maxItems) {
      return this.failure("queue-full", "The outgoing queue is full.");
    }
    const serialized = this.serialize(nextItems, nextSentIds);
    if (serialized === null) {
      return this.failure("queue-full", "The queue would exceed its storage limit.");
    }
    try {
      this.storage.setItem(this.storageKey, serialized);
    } catch {
      this.storageError = "The queue could not be saved on this device.";
      return this.failure("storage-unavailable", "The queue could not be saved on this device.");
    }
    this.items = nextItems;
    this.sentIds = nextSentIds.slice(-MAX_SENT_LEDGER);
    this.storageError = undefined;
    this.notify();
    return null;
  }

  private validateBody(body: unknown): QueueFailure | null {
    if (typeof body !== "string" || body.trim() === "") {
      return this.failure("invalid-message", "A message cannot be empty.");
    }
    if (byteLength(body) > this.maxMessageBytes) {
      return this.failure("message-too-large", "The message is too large to queue.");
    }
    return null;
  }

  /** Queues one message with a client-generated id; duplicate ids are ignored. */
  enqueue(input: { sessionId: string; body: string; id?: string }): EnqueueResult {
    if (this.blocked) {
      return this.failure("queue-read-only", "The saved queue could not be read safely.");
    }
    if (!input || typeof input.sessionId !== "string" || !SESSION_PATTERN.test(input.sessionId)) {
      return this.failure("invalid-message", "The message has no valid session.");
    }
    const bodyError = this.validateBody(input.body);
    if (bodyError) return bodyError;

    const id = input.id ?? this.newId();
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      return this.failure("invalid-id", "The message id is not valid.");
    }
    const existing = this.items.find((item) => item.id === id);
    if (existing) return { status: "duplicate", item: cloneMessage(existing) };
    if (this.sentIds.includes(id)) {
      return { status: "duplicate", item: this.items.find((item) => item.id === id) ?? { id, sessionId: input.sessionId, body: input.body, createdAt: this.now(), updatedAt: this.now(), attempts: 0, nextAttemptAt: this.now(), state: "failed", lastError: "Already sent." } };
    }

    const now = this.now();
    const item: OutboundMessage = {
      id,
      sessionId: input.sessionId,
      body: input.body,
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      nextAttemptAt: now,
      state: "pending",
    };
    const failure = this.commit([...this.items, item], this.sentIds);
    if (failure) return failure;
    return { status: "queued", item: cloneMessage(item) };
  }

  /** Edits a pending or failed message in place (same id). */
  edit(id: string, body: string): QueueMutationResult {
    if (this.blocked) {
      return this.failure("queue-read-only", "The saved queue could not be read safely.");
    }
    const bodyError = this.validateBody(body);
    if (bodyError) return bodyError;
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return this.failure("not-found", "That queued message no longer exists.");
    if (item.state === "sending") {
      return this.failure("in-flight", "That message is already being sent.");
    }
    const now = this.now();
    const updated: OutboundMessage = {
      ...item,
      body,
      updatedAt: now,
      // Editing is a deliberate retry of changed content.
      state: "pending",
      attempts: 0,
      nextAttemptAt: now,
      lastError: undefined,
      lastStatus: undefined,
    };
    const nextItems = this.items.map((entry) => (entry.id === id ? updated : entry));
    const failure = this.commit(nextItems, this.sentIds);
    if (failure) return failure;
    return { status: "edited", item: cloneMessage(updated) };
  }

  /** Cancels a pending or failed message; in-flight sends cannot be cancelled. */
  cancel(id: string): QueueMutationResult {
    if (this.blocked) {
      return this.failure("queue-read-only", "The saved queue could not be read safely.");
    }
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return this.failure("not-found", "That queued message no longer exists.");
    if (item.state === "sending") {
      return this.failure("in-flight", "That message is already being sent.");
    }
    const failure = this.commit(
      this.items.filter((entry) => entry.id !== id),
      this.sentIds,
    );
    if (failure) return failure;
    return { status: "cancelled", id };
  }

  /** Manually requeues a failed message (a deliberate new attempt). */
  retry(id: string): QueueMutationResult {
    if (this.blocked) {
      return this.failure("queue-read-only", "The saved queue could not be read safely.");
    }
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return this.failure("not-found", "That queued message no longer exists.");
    if (item.state !== "failed") {
      return this.failure("invalid-message", "Only failed messages can be retried manually.");
    }
    const now = this.now();
    const updated: OutboundMessage = {
      ...item,
      state: "pending",
      attempts: 0,
      nextAttemptAt: now,
      updatedAt: now,
      lastError: undefined,
      lastStatus: undefined,
    };
    const failure = this.commit(
      this.items.map((entry) => (entry.id === id ? updated : entry)),
      this.sentIds,
    );
    if (failure) return failure;
    return { status: "queued", item: cloneMessage(updated) };
  }

  private backoffDelay(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    const raw = Math.min(this.retryMaxMs, this.retryBaseMs * Math.pow(this.retryFactor, exponent));
    return Math.max(0, Math.min(this.retryMaxMs, Math.round(raw)));
  }

  private sortedItems(): OutboundMessage[] {
    return [...this.items].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Replays due pending messages in order. Concurrent calls share one run. */
  drain(): Promise<OutboundDrainResult> {
    if (this.drainPromise) return this.drainPromise;
    const run = this.runDrain().finally(() => {
      if (this.drainPromise === run) this.drainPromise = undefined;
      if (this.started) this.scheduleRetryTimer();
      this.notify();
    });
    this.drainPromise = run;
    return run;
  }

  private async runDrain(): Promise<OutboundDrainResult> {
    this.online = this.safeIsOnline();
    const result = emptyDrainResult(!this.online);
    if (!this.online) return result;
    if (this.blocked) {
      result.stoppedOn = "blocked";
      return result;
    }

    const ordered = this.sortedItems();
    for (const snapshot of ordered) {
      if (!this.online) {
        result.offline = true;
        result.stoppedOn = "offline";
        break;
      }
      if (this.sentIds.includes(snapshot.id)) {
        // Duplicate ledger guard: remove an already-sent id without calling
        // the transport again.
        const failure = this.commit(
          this.items.filter((item) => item.id !== snapshot.id),
          this.sentIds,
        );
        if (failure) result.stoppedOn = "storage";
        result.skipped += 1;
        continue;
      }
      const current = this.items.find((item) => item.id === snapshot.id);
      if (!current || current.state !== "pending") continue;
      const now = this.now();
      if (current.nextAttemptAt > now) {
        result.skipped += 1;
        result.stoppedOn = "retry";
        break;
      }
      if (current.attempts >= this.maxAttempts) {
        const failedItem: OutboundMessage = {
          ...current,
          state: "failed",
          lastError: "Retry limit reached.",
          updatedAt: now,
        };
        const failure = this.commit(
          this.items.map((item) => (item.id === current.id ? failedItem : item)),
          this.sentIds,
        );
        if (failure) {
          result.stoppedOn = "storage";
          break;
        }
        result.failed += 1;
        continue;
      }

      const sending: OutboundMessage = {
        ...current,
        state: "sending",
        attempts: current.attempts + 1,
        updatedAt: now,
      };
      const sendingFailure = this.commit(
        this.items.map((item) => (item.id === current.id ? sending : item)),
        this.sentIds,
      );
      if (sendingFailure) {
        result.stoppedOn = "storage";
        break;
      }
      result.attempted += 1;

      let status: number | undefined;
      let networkError = false;
      try {
        const response = await this.transport.send(cloneMessage(sending));
        status = response?.status;
        if (typeof status !== "number" || !Number.isFinite(status)) {
          throw new Error("invalid transport response");
        }
      } catch {
        networkError = true;
      }

      const latest = this.items.find((item) => item.id === sending.id) ?? sending;
      if (!networkError && status !== undefined) {
        const outcome = classifyStatus(status);
        if (outcome === "acked") {
          const nextSentIds = [...this.sentIds.filter((id) => id !== latest.id), latest.id].slice(
            -MAX_SENT_LEDGER,
          );
          const nextItems = this.items.filter((item) => item.id !== latest.id);
          const failure = this.commit(nextItems, nextSentIds);
          if (failure) {
            // The server accepted it; never keep it pending in memory even if
            // persisting the ledger failed. Storage still holds `sending`, so
            // a restart will not resend it automatically.
            this.items = nextItems;
            this.sentIds = nextSentIds;
            this.storageError = "The sent confirmation could not be saved.";
            this.notify();
          }
          result.sent += 1;
          continue;
        }
        if (outcome === "failed") {
          const failedItem: OutboundMessage = {
            ...latest,
            state: "failed",
            lastStatus: status,
            lastError: `HTTP ${status}`,
            updatedAt: this.now(),
          };
          const failure = this.commit(
            this.items.map((item) => (item.id === latest.id ? failedItem : item)),
            this.sentIds,
          );
          if (failure) {
            result.stoppedOn = "storage";
            break;
          }
          result.failed += 1;
          continue;
        }
      }

      // Transient failure: bounded exponential backoff; stop so later
      // messages cannot overtake this one.
      const nowAfter = this.now();
      const attempts = latest.attempts;
      if (attempts >= this.maxAttempts) {
        const failedItem: OutboundMessage = {
          ...latest,
          state: "failed",
          lastError: networkError ? "Network error." : `HTTP ${status}`,
          lastStatus: networkError ? latest.lastStatus : status,
          updatedAt: nowAfter,
        };
        const failure = this.commit(
          this.items.map((item) => (item.id === latest.id ? failedItem : item)),
          this.sentIds,
        );
        if (failure) {
          result.stoppedOn = "storage";
          break;
        }
        result.failed += 1;
        continue;
      }
      const delay = this.backoffDelay(attempts);
      const retryItem: OutboundMessage = {
        ...latest,
        state: "pending",
        nextAttemptAt: nowAfter + delay,
        lastStatus: networkError ? latest.lastStatus : status,
        lastError: networkError ? "Network error." : `HTTP ${status}`,
        updatedAt: nowAfter,
      };
      const failure = this.commit(
        this.items.map((item) => (item.id === latest.id ? retryItem : item)),
        this.sentIds,
      );
      if (failure) {
        result.stoppedOn = "storage";
        break;
      }
      result.retried += 1;
      result.stoppedOn = "retry";
      break;
    }
    return result;
  }

  private scheduleRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      this.scheduler.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (!this.started || !this.online) return;
    const pendingDue = this.items
      .filter((item) => item.state === "pending")
      .map((item) => item.nextAttemptAt);
    if (pendingDue.length === 0) return;
    const now = this.now();
    const earliest = Math.min(...pendingDue);
    // Bound the scheduled delay so a clock jump cannot park a retry forever.
    const delay = Math.max(0, Math.min(this.retryMaxMs, earliest - now));
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = undefined;
      void this.drain();
    }, delay);
  }

  /** Starts reconnect handling and retry scheduling. Returns an idempotent stop. */
  start(): () => void {
    if (!this.started) {
      this.started = true;
      try {
        this.unsubscribeConnectivity = this.connectivity.subscribe?.((online) => {
          if (online) {
            void this.drain();
          } else {
            this.online = false;
            this.notify();
          }
        });
      } catch {
        this.unsubscribeConnectivity = undefined;
      }
    }
    this.online = this.safeIsOnline();
    if (this.online) void this.drain();
    else this.scheduleRetryTimer();
    return () => this.stop();
  }

  stop(): void {
    if (!this.started && this.retryTimer === undefined && !this.unsubscribeConnectivity) return;
    this.started = false;
    try {
      this.unsubscribeConnectivity?.();
    } catch {
      /* ignore listener cleanup failures */
    }
    this.unsubscribeConnectivity = undefined;
    if (this.retryTimer !== undefined) {
      this.scheduler.clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const state = this.getViewState();
    for (const listener of [...this.listeners]) listener(state);
  }

  /** Current pending/failed state for the UI. */
  getViewState(): OutboundQueueViewState {
    const ordered = this.sortedItems().map(cloneMessage);
    const state: OutboundQueueViewState = {
      pending: ordered.filter((item) => item.state === "pending"),
      sending: ordered.filter((item) => item.state === "sending"),
      failed: ordered.filter((item) => item.state === "failed"),
      online: this.online,
    };
    if (this.storageError) state.error = this.storageError;
    return state;
  }

  subscribe(listener: (state: OutboundQueueViewState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Stops timers/listeners; call on shell teardown. */
  dispose(): void {
    this.stop();
    this.listeners.clear();
  }
}

export interface OutboundQueueHandlers {
  onEdit?: (id: string, body: string) => void;
  onCancel?: (id: string) => void;
  onRetry?: (id: string) => void;
}

function snippet(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > 40 ? `${compact.slice(0, 39)}…` : compact;
}

/**
 * Accessible pending/failed view: real buttons with labels, live status,
 * textContent only, no handlers on non-interactive elements.
 */
export function renderOutboundQueue(
  container: HTMLElement,
  state: OutboundQueueViewState,
  handlers: OutboundQueueHandlers = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();

  const section = doc.createElement("section");
  section.className = "m4-outbound-queue";
  section.setAttribute("aria-label", "Outgoing messages");

  const heading = doc.createElement("h2");
  heading.textContent = "Outgoing messages";
  section.appendChild(heading);

  const summary = doc.createElement("p");
  summary.className = "m4-outbound-summary";
  summary.setAttribute("role", "status");
  summary.setAttribute("aria-live", "polite");
  const pendingCount = state.pending.length + state.sending.length;
  const parts: string[] = [];
  parts.push(`${pendingCount} waiting`);
  if (state.failed.length > 0) parts.push(`${state.failed.length} failed`);
  if (!state.online) parts.push("offline");
  summary.textContent = parts.join(" · ");
  section.appendChild(summary);

  if (state.error) {
    const alert = doc.createElement("p");
    alert.className = "m4-outbound-error";
    alert.setAttribute("role", "alert");
    alert.textContent = state.error;
    section.appendChild(alert);
  }

  if (pendingCount === 0 && state.failed.length === 0) {
    const empty = doc.createElement("p");
    empty.className = "m4-outbound-empty";
    empty.setAttribute("role", "note");
    empty.textContent = "No messages are waiting to send.";
    section.appendChild(empty);
  }

  const renderGroup = (
    title: string,
    group: readonly OutboundMessage[],
    groupKind: "pending" | "failed",
  ): void => {
    if (group.length === 0) return;
    const groupSection = doc.createElement("div");
    groupSection.className = `m4-outbound-group m4-outbound-group--${groupKind}`;
    const groupHeading = doc.createElement("h3");
    groupHeading.textContent = title;
    groupSection.appendChild(groupHeading);
    const list = doc.createElement("ul");
    list.className = "m4-outbound-list";
    list.setAttribute("role", "list");

    for (const item of group) {
      const row = doc.createElement("li");
      row.className = "m4-outbound-item";
      const body = doc.createElement("p");
      body.className = "m4-outbound-body";
      body.textContent = item.body;
      row.appendChild(body);

      const meta = doc.createElement("p");
      meta.className = "m4-outbound-meta";
      if (item.state === "sending") {
        meta.textContent = "Sending now…";
      } else if (item.state === "failed") {
        meta.textContent = item.lastError
          ? `Failed: ${item.lastError}`
          : "Failed to send.";
      } else if (item.attempts > 0) {
        meta.textContent = `Waiting to retry${item.lastError ? ` (${item.lastError})` : ""}.`;
      } else {
        meta.textContent = "Waiting to send.";
      }
      row.appendChild(meta);

      if (item.state !== "sending") {
        const actions = doc.createElement("div");
        actions.className = "m4-outbound-actions";
        const label = snippet(item.body);

        if (item.state === "failed" && handlers.onRetry) {
          const retry = doc.createElement("button");
          retry.type = "button";
          retry.textContent = "Retry";
          retry.setAttribute("aria-label", `Retry message: ${label}`);
          retry.addEventListener("click", () => handlers.onRetry?.(item.id));
          actions.appendChild(retry);
        }
        if (handlers.onEdit) {
          const edit = doc.createElement("button");
          edit.type = "button";
          edit.textContent = "Edit";
          edit.setAttribute("aria-label", `Edit message: ${label}`);
          edit.addEventListener("click", () => handlers.onEdit?.(item.id, item.body));
          actions.appendChild(edit);
        }
        if (handlers.onCancel) {
          const cancel = doc.createElement("button");
          cancel.type = "button";
          cancel.textContent = "Cancel";
          cancel.setAttribute("aria-label", `Cancel message: ${label}`);
          cancel.addEventListener("click", () => handlers.onCancel?.(item.id));
          actions.appendChild(cancel);
        }
        if (actions.childNodes.length > 0) row.appendChild(actions);
      }

      list.appendChild(row);
    }
    groupSection.appendChild(list);
    section.appendChild(groupSection);
  };

  const pendingGroup = [...state.sending, ...state.pending].sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  renderGroup("Pending", pendingGroup, "pending");
  renderGroup("Failed", state.failed, "failed");

  container.appendChild(section);
}

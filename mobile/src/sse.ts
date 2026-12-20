/**
 * Resumable Server-Sent Events client for the mobile shell.
 *
 * - Reconnects with Last-Event-ID and bounded exponential backoff whose cap
 *   stays below two seconds (MAX_RECONNECT_DELAY_MS).
 * - Dedupes delivered events by event id or cursor across reconnects.
 * - Pauses on background/offline and resumes immediately on foreground/online.
 * - Takes an injectable transport (fetch stream or EventSource wrapper) so the
 *   network path is testable without sockets.
 */

import type { AppLifecycleAdapter, LifecycleState } from "./lifecycle";
import type { NetworkAdapter, NetworkStatus } from "./network";

export interface SseEvent {
  id?: string;
  event?: string;
  data: string;
  cursor?: string;
  retryMs?: number;
}

export interface SseConnectRequest {
  url: string;
  lastEventId: string | null;
}

export interface SseTransportHandlers {
  onOpen(): void;
  onEvent(event: SseEvent): void;
  onError(error?: unknown): void;
  onClose?(): void;
}

export interface SseConnection {
  close(): void;
}

export interface SseTransport {
  open(request: SseConnectRequest, handlers: SseTransportHandlers): SseConnection;
}

export type SseStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "paused"
  | "closed";

export type PauseReason = "manual" | "offline" | "background";

export interface SseStatusDetail {
  reason?: PauseReason;
  attempt?: number;
  delayMs?: number;
}

export interface SseBackoffOptions {
  initialMs?: number;
  factor?: number;
  maxMs?: number;
  maxAttempts?: number;
}

export interface SseClientOptions {
  url: string;
  transport: SseTransport;
  network?: NetworkAdapter;
  lifecycle?: AppLifecycleAdapter;
  onEvent?: (event: SseEvent) => void;
  onStatus?: (status: SseStatus, detail?: SseStatusDetail) => void;
  backoff?: SseBackoffOptions;
  /** Maximum number of event keys retained for duplicate suppression. */
  maxSeenIds?: number;
}

/** Hard ceiling for reconnect delays. Always strictly below two seconds. */
export const MAX_RECONNECT_DELAY_MS = 1500;
export const DEFAULT_INITIAL_RECONNECT_MS = 250;
export const DEFAULT_BACKOFF_FACTOR = 2;
export const DEFAULT_MAX_ATTEMPTS = 8;
export const DEFAULT_MAX_SEEN_IDS = 2048;

function payloadCursor(data: string): string | null {
  if (!data) return null;
  const trimmed = data.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const candidate = record.cursor ?? record.id;
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
    if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  } catch {
    /* not JSON: no cursor */
  }
  return null;
}

/** Resume cursor for Last-Event-ID: event id, then explicit cursor, then payload. */
export function sseEventCursor(event: SseEvent): string | null {
  if (typeof event.id === "string" && event.id.length > 0) return event.id;
  if (typeof event.cursor === "string" && event.cursor.length > 0) return event.cursor;
  return payloadCursor(event.data);
}

/** Dedupe key: prefer the SSE event id, then an explicit/payload cursor. */
export function sseEventKey(event: SseEvent): string | null {
  if (typeof event.id === "string" && event.id.length > 0) return `id:${event.id}`;
  if (typeof event.cursor === "string" && event.cursor.length > 0) {
    return `cursor:${event.cursor}`;
  }
  const cursor = payloadCursor(event.data);
  return cursor ? `cursor:${cursor}` : null;
}

interface ActiveConnectionToken {
  id: number;
  connection: SseConnection | null;
  invalidated: boolean;
}

export interface SseClientStats {
  eventsReceived: number;
  duplicatesDropped: number;
  connects: number;
  reconnects: number;
}

export class SseClient {
  private readonly url: string;
  private readonly transport: SseTransport;
  private readonly network: NetworkAdapter | undefined;
  private readonly lifecycle: AppLifecycleAdapter | undefined;
  private readonly onEvent: ((event: SseEvent) => void) | undefined;
  private readonly onStatus:
    | ((status: SseStatus, detail?: SseStatusDetail) => void)
    | undefined;
  private readonly initialMs: number;
  private readonly factor: number;
  private readonly maxMs: number;
  private readonly maxAttempts: number;
  private readonly maxSeenIds: number;

  private status: SseStatus = "idle";
  private statusDetail: SseStatusDetail | undefined;
  private lastEventId: string | null = null;
  private seen = new Map<string, true>();
  private pauseReasons = new Set<PauseReason>();
  private activeToken: ActiveConnectionToken | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private generation = 0;
  private stopped = true;
  private unsubscribers: Array<() => void> = [];
  private stats: SseClientStats = {
    eventsReceived: 0,
    duplicatesDropped: 0,
    connects: 0,
    reconnects: 0,
  };

  constructor(options: SseClientOptions) {
    this.url = options.url;
    this.transport = options.transport;
    this.network = options.network;
    this.lifecycle = options.lifecycle;
    this.onEvent = options.onEvent;
    this.onStatus = options.onStatus;
    const backoff = options.backoff ?? {};
    const configuredMax = backoff.maxMs ?? MAX_RECONNECT_DELAY_MS;
    this.maxMs = Math.max(1, Math.min(configuredMax, MAX_RECONNECT_DELAY_MS));
    this.initialMs = Math.max(1, Math.min(backoff.initialMs ?? DEFAULT_INITIAL_RECONNECT_MS, this.maxMs));
    this.factor = Math.max(1, backoff.factor ?? DEFAULT_BACKOFF_FACTOR);
    this.maxAttempts = Math.max(1, backoff.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.maxSeenIds = Math.max(1, options.maxSeenIds ?? DEFAULT_MAX_SEEN_IDS);

    if (this.network) {
      this.unsubscribers.push(
        this.network.subscribe((status) => this.handleNetworkStatus(status)),
      );
    }
    if (this.lifecycle) {
      this.unsubscribers.push(
        this.lifecycle.subscribe((state) => this.handleLifecycleState(state)),
      );
    }
  }

  getStatus(): SseStatus {
    return this.status;
  }

  getStatusDetail(): SseStatusDetail | undefined {
    return this.statusDetail;
  }

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  isPaused(): boolean {
    return this.pauseReasons.size > 0;
  }

  getPauseReasons(): PauseReason[] {
    return [...this.pauseReasons];
  }

  getStats(): SseClientStats {
    return { ...this.stats };
  }

  /** Delay used for a given 1-based retry attempt. Always < 2s. */
  reconnectDelayMs(attempt: number): number {
    const safeAttempt = Math.max(1, Math.floor(attempt));
    const raw = this.initialMs * Math.pow(this.factor, safeAttempt - 1);
    return Math.max(1, Math.min(this.maxMs, Math.round(raw)));
  }

  start(): void {
    this.stopped = false;
    if (this.pauseReasons.size > 0) {
      this.setStatus("paused", { reason: this.primaryReason() });
      return;
    }
    if (this.activeToken || this.reconnectTimer) return;
    this.attempt = 0;
    this.connectNow();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    this.closeActiveConnection();
    this.setStatus("closed");
  }

  pause(reason: PauseReason = "manual"): void {
    this.pauseReasons.add(reason);
    this.clearReconnectTimer();
    this.closeActiveConnection();
    this.setStatus("paused", { reason });
  }

  resume(reason?: PauseReason): void {
    if (reason) this.pauseReasons.delete(reason);
    else this.pauseReasons.clear();
    if (this.stopped) return;
    this.clearReconnectTimer();
    if (this.pauseReasons.size > 0) {
      // Another reason (for example offline while resuming from background)
      // still holds the stream: report the remaining reason, stay paused.
      this.setStatus("paused", { reason: this.primaryReason() });
      return;
    }
    if (this.activeToken) return;
    this.attempt = 0;
    this.connectNow();
  }

  dispose(): void {
    this.stop();
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        /* ignore adapter teardown errors */
      }
    }
  }

  private handleNetworkStatus(status: NetworkStatus): void {
    if (status.online) this.resume("offline");
    else this.pause("offline");
  }

  private handleLifecycleState(state: LifecycleState): void {
    if (state === "active") this.resume("background");
    else this.pause("background");
  }

  private primaryReason(): PauseReason | undefined {
    if (this.pauseReasons.has("offline")) return "offline";
    if (this.pauseReasons.has("background")) return "background";
    if (this.pauseReasons.has("manual")) return "manual";
    return undefined;
  }

  private setStatus(status: SseStatus, detail?: SseStatusDetail): void {
    this.status = status;
    this.statusDetail = detail;
    this.onStatus?.(status, detail);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeActiveConnection(): void {
    const token = this.activeToken;
    if (!token) return;
    this.activeToken = null;
    token.invalidated = true;
    const connection = token.connection;
    token.connection = null;
    if (connection) {
      try {
        connection.close();
      } catch {
        /* ignore transport close errors */
      }
    }
  }

  private connectNow(): void {
    if (this.stopped || this.pauseReasons.size > 0 || this.activeToken) return;
    const isReconnect = this.stats.connects > 0;
    this.stats.connects += 1;
    if (isReconnect) this.stats.reconnects += 1;

    const token: ActiveConnectionToken = {
      id: ++this.generation,
      connection: null,
      invalidated: false,
    };
    this.activeToken = token;
    this.setStatus("connecting", {
      attempt: this.attempt > 0 ? this.attempt : undefined,
    });

    const handlers: SseTransportHandlers = {
      onOpen: () => {
        if (token !== this.activeToken || token.invalidated) return;
        this.attempt = 0;
        this.setStatus("open");
      },
      onEvent: (event) => {
        if (token !== this.activeToken || token.invalidated) return;
        this.handleIncomingEvent(event);
      },
      onError: (error) => {
        this.handleFailure(token, error);
      },
      onClose: () => {
        this.handleFailure(token, undefined);
      },
    };

    let connection: SseConnection;
    try {
      connection = this.transport.open(
        { url: this.url, lastEventId: this.lastEventId },
        handlers,
      );
    } catch (error) {
      this.handleFailure(token, error);
      return;
    }
    token.connection = connection;
    if (token.invalidated || token !== this.activeToken) {
      try {
        connection.close();
      } catch {
        /* ignore transport close errors */
      }
    }
  }

  private handleIncomingEvent(event: SseEvent): void {
    const key = sseEventKey(event);
    if (key !== null && this.seen.has(key)) {
      this.stats.duplicatesDropped += 1;
      return;
    }
    if (key !== null) {
      this.seen.set(key, true);
      while (this.seen.size > this.maxSeenIds) {
        const oldest = this.seen.keys().next().value;
        if (oldest === undefined) break;
        this.seen.delete(oldest);
      }
    }
    const cursor = sseEventCursor(event);
    if (cursor !== null) this.lastEventId = cursor;
    if (typeof event.retryMs === "number" && Number.isFinite(event.retryMs)) {
      // Server-provided retry hints are clamped to the same <2s ceiling.
      this.retryHintMs = Math.max(1, Math.min(event.retryMs, this.maxMs));
    }
    this.stats.eventsReceived += 1;
    this.onEvent?.(event);
  }

  private retryHintMs: number | null = null;

  private handleFailure(token: ActiveConnectionToken, error?: unknown): void {
    if (token !== this.activeToken) return;
    token.invalidated = true;
    this.activeToken = null;
    const connection = token.connection;
    token.connection = null;
    if (connection) {
      try {
        connection.close();
      } catch {
        /* ignore transport close errors */
      }
    }
    if (this.stopped) {
      this.setStatus("closed");
      return;
    }
    if (this.pauseReasons.size > 0) {
      this.setStatus("paused", { reason: this.primaryReason() });
      return;
    }
    this.scheduleReconnect(error);
  }

  private scheduleReconnect(_error?: unknown): void {
    if (this.reconnectTimer !== null) return;
    this.attempt += 1;
    if (this.attempt > this.maxAttempts) {
      this.setStatus("closed", { attempt: this.attempt });
      return;
    }
    const delay = this.retryHintMs ?? this.reconnectDelayMs(this.attempt);
    this.setStatus("reconnecting", { attempt: this.attempt, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.pauseReasons.size > 0) return;
      this.connectNow();
    }, delay);
  }
}

export interface SseParser {
  push(chunk: string): SseEvent[];
  end(): SseEvent[];
}

/** Incremental parser for the text/event-stream wire format. */
export function createSseParser(): SseParser {
  let buffer = "";
  let dataLines: string[] = [];
  let eventName: string | undefined;
  let eventId: string | undefined;
  let retryMs: number | undefined;

  const dispatch = (out: SseEvent[]) => {
    if (dataLines.length === 0 && eventName === undefined) {
      eventId = undefined;
      retryMs = undefined;
      return;
    }
    const event: SseEvent = {
      data: dataLines.join("\n"),
    };
    if (eventName !== undefined) event.event = eventName;
    if (eventId !== undefined) event.id = eventId;
    if (retryMs !== undefined) event.retryMs = retryMs;
    out.push(event);
    dataLines = [];
    eventName = undefined;
    eventId = undefined;
    retryMs = undefined;
  };

  const processLine = (rawLine: string, out: SseEvent[]) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      dispatch(out);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        if (!value.includes("\u0000")) eventId = value;
        break;
      case "retry": {
        if (/^\d+$/.test(value)) retryMs = Number(value);
        break;
      }
      default:
        break;
    }
  };

  const drain = (out: SseEvent[], flushPartial: boolean) => {
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      processLine(line, out);
      index = buffer.indexOf("\n");
    }
    if (flushPartial && buffer.length > 0) {
      processLine(buffer, out);
      buffer = "";
    }
  };

  return {
    push(chunk: string): SseEvent[] {
      buffer += chunk;
      const out: SseEvent[] = [];
      drain(out, false);
      return out;
    },
    end(): SseEvent[] {
      const out: SseEvent[] = [];
      drain(out, true);
      if (buffer.length > 0) {
        processLine(buffer, out);
        buffer = "";
      }
      dispatch(out);
      return out;
    },
  };
}

export interface FetchLikeResponse {
  ok: boolean;
  status?: number;
  statusText?: string;
  body?: {
    getReader?: () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?(): Promise<void> | void;
    };
  } | null;
  text?: () => Promise<string>;
}

export interface FetchLikeInit {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  cache?: RequestCache;
}

export type FetchLike = (input: string, init: FetchLikeInit) => Promise<FetchLikeResponse>;

export interface FetchSseTransportOptions {
  fetchImpl?: FetchLike;
}

/** SSE transport over fetch + a ReadableStream body. */
export function createFetchSseTransport(options: FetchSseTransportOptions = {}): SseTransport {
  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((input, init) => {
      if (typeof fetch !== "function") {
        return Promise.reject(new Error("fetch is unavailable in this environment"));
      }
      return fetch(input, init) as unknown as Promise<FetchLikeResponse>;
    });

  return {
    open(request, handlers) {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      let closed = false;
      let reader: ReturnType<NonNullable<NonNullable<FetchLikeResponse["body"]>["getReader"]>> | null = null;

      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      };
      if (request.lastEventId) headers["Last-Event-ID"] = request.lastEventId;

      const parser = createSseParser();
      const deliver = (events: SseEvent[]) => {
        if (closed) return;
        for (const event of events) {
          if (closed) return;
          handlers.onEvent(event);
        }
      };

      void fetchImpl(request.url, {
        method: "GET",
        headers,
        signal: controller?.signal,
        cache: "no-store",
      })
        .then(async (response) => {
          if (closed) return;
          if (!response || !response.ok) {
            handlers.onError(
              new Error(
                `SSE request failed with status ${response?.status ?? "unknown"}`,
              ),
            );
            return;
          }
          handlers.onOpen();
          const body = response.body;
          if (body && typeof body.getReader === "function") {
            reader = body.getReader();
            const decoder = new TextDecoder();
            while (!closed) {
              const result = await reader.read();
              if (result.done) break;
              if (result.value) {
                deliver(parser.push(decoder.decode(result.value, { stream: true })));
              }
            }
            if (!closed) {
              const tail = decoder.decode();
              if (tail) deliver(parser.push(tail));
              deliver(parser.end());
              if (!closed) handlers.onClose?.();
            }
            return;
          }
          if (typeof response.text === "function") {
            const text = await response.text();
            if (closed) return;
            deliver(parser.push(text));
            deliver(parser.end());
            if (!closed) handlers.onClose?.();
          }
        })
        .catch((error: unknown) => {
          if (closed) return;
          const name =
            error && typeof error === "object" && "name" in error
              ? String((error as { name?: unknown }).name)
              : "";
          if (name === "AbortError") return;
          handlers.onError(error);
        });

      return {
        close() {
          if (closed) return;
          closed = true;
          try {
            controller?.abort();
          } catch {
            /* ignore abort errors */
          }
          if (reader && typeof reader.cancel === "function") {
            void Promise.resolve(reader.cancel()).catch(() => {
              /* ignore cancel errors */
            });
          }
        },
      };
    },
  };
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  close(): void;
}

export type EventSourceCtor = new (url: string) => EventSourceLike;

export interface EventSourceTransportOptions {
  EventSourceImpl?: EventSourceCtor;
  /** Additional named events to listen for besides `message`. */
  eventNames?: string[];
}

/** Append the resume cursor as a query parameter for transports without headers. */
export function appendLastEventId(url: string, lastEventId: string | null): string {
  if (!lastEventId) return url;
  try {
    const parsed = new URL(url, "https://dirgha.invalid");
    parsed.searchParams.set("lastEventId", lastEventId);
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return parsed.toString();
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const separator = url.includes("?") ? "&" : "?";
    return `${url}${separator}lastEventId=${encodeURIComponent(lastEventId)}`;
  }
}

function toSseEvent(event: unknown): SseEvent {
  const record = (event ?? {}) as { data?: unknown; lastEventId?: unknown; type?: unknown };
  const parsed: SseEvent = {
    data: typeof record.data === "string" ? record.data : String(record.data ?? ""),
  };
  if (typeof record.lastEventId === "string" && record.lastEventId.length > 0) {
    parsed.id = record.lastEventId;
  }
  if (typeof record.type === "string" && record.type.length > 0 && record.type !== "message") {
    parsed.event = record.type;
  }
  return parsed;
}

/** SSE transport over a standard EventSource implementation. */
export function createEventSourceTransport(
  options: EventSourceTransportOptions = {},
): SseTransport {
  const Ctor =
    options.EventSourceImpl ??
    (typeof EventSource !== "undefined"
      ? (EventSource as unknown as EventSourceCtor)
      : undefined);
  const extraEvents = options.eventNames ?? [];

  return {
    open(request, handlers) {
      if (!Ctor) {
        let closed = false;
        queueMicrotask(() => {
          if (!closed) handlers.onError(new Error("EventSource is unavailable"));
        });
        return {
          close() {
            closed = true;
          },
        };
      }
      const source = new Ctor(appendLastEventId(request.url, request.lastEventId));
      let closed = false;
      const onOpen = () => {
        if (!closed) handlers.onOpen();
      };
      const onMessage = (event: unknown) => {
        if (!closed) handlers.onEvent(toSseEvent(event));
      };
      const onError = (event: unknown) => {
        if (!closed) handlers.onError(event);
      };
      source.addEventListener("open", onOpen);
      source.addEventListener("message", onMessage);
      source.addEventListener("error", onError);
      for (const name of extraEvents) {
        source.addEventListener(name, onMessage);
      }
      return {
        close() {
          if (closed) return;
          closed = true;
          source.removeEventListener?.("open", onOpen);
          source.removeEventListener?.("message", onMessage);
          source.removeEventListener?.("error", onError);
          for (const name of extraEvents) {
            source.removeEventListener?.(name, onMessage);
          }
          source.close();
        },
      };
    },
  };
}

/**
 * CLI-36: MCP event channels — server-initiated push into a live session.
 *
 * An MCP server can send JSON-RPC *notifications* (no `id`): resource updates,
 * `tools/list_changed`, progress, or application-defined events. A request/
 * response client drops them; a session that wants live updates must subscribe.
 *
 * This module is the subscription side of that contract:
 *
 *   - `McpEventChannel` binds to a transport's notification stream, applies a
 *     per-topic filter, and delivers events to session subscribers;
 *   - delivery is bounded: a slow consumer gets backpressure, and when its
 *     queue overflows the oldest event is dropped and counted rather than
 *     growing memory without limit or throwing into the transport handler;
 *   - it never touches IO itself — the transport and the clock are injected, so
 *     the whole thing is testable against a fake server with no sockets.
 *
 * The channel deliberately keeps the raw `method`/`params` envelope: an MCP
 * notification's payload is server-defined, and re-shaping it here would make
 * the channel step between a server and its client rather than route for it.
 */

/** One server notification as it arrived on the wire. */
export interface McpNotification {
  method: string;
  params?: unknown;
}

/** A live session's inbox. `push` returns false when the event was dropped. */
export interface SessionEventSink {
  push(event: McpNotification): boolean;
}

export interface McpEventChannelOptions {
  /**
   * Maximum queued events per subscriber before backpressure drops the oldest.
   * Default 256 — enough for a burst of progress updates, small enough that a
   * wedged consumer cannot exhaust memory.
   */
  maxQueue?: number;
  /** Called whenever an event is dropped for backpressure (for telemetry). */
  onDrop?: (event: McpNotification, reason: "overflow" | "closed") => void;
}

interface Subscriber {
  filter: (event: McpNotification) => boolean;
  sink: SessionEventSink;
  queue: McpNotification[];
  dropped: number;
}

export interface ChannelStats {
  delivered: number;
  dropped: number;
  subscribers: number;
  queued: number;
}

/** True for a well-formed JSON-RPC notification envelope (no id). */
export function isMcpNotification(raw: unknown): raw is McpNotification {
  if (typeof raw !== "object" || raw === null) return false;
  const msg = raw as { jsonrpc?: unknown; method?: unknown; id?: unknown };
  return (
    msg.jsonrpc === "2.0" &&
    typeof msg.method === "string" &&
    msg.method.length > 0 &&
    msg.id === undefined
  );
}

/** A notification already parsed by the client (no wire envelope). */
function isParsedEvent(raw: unknown): raw is McpNotification {
  if (typeof raw !== "object" || raw === null) return false;
  const msg = raw as { method?: unknown; id?: unknown };
  return (
    typeof msg.method === "string" && msg.method.length > 0 && msg.id === undefined
  );
}

export class McpEventChannel {
  private readonly maxQueue: number;
  private readonly onDrop?: McpEventChannelOptions["onDrop"];
  private subscribers: Subscriber[] = [];
  private delivered = 0;
  private dropped = 0;
  private closed = false;

  constructor(opts: McpEventChannelOptions = {}) {
    this.maxQueue = Math.max(1, opts.maxQueue ?? 256);
    this.onDrop = opts.onDrop;
  }

  /**
   * Subscribe a session sink to events matching `filter` (default: all).
   * Returns an unsubscribe function. Subscribing after close throws — a closed
   * channel has no source of events, so accepting a subscriber would silently
   * never deliver.
   */
  subscribe(
    sink: SessionEventSink,
    filter: (event: McpNotification) => boolean = () => true,
  ): () => void {
    if (this.closed) throw new Error("McpEventChannel is closed; cannot subscribe");
    const sub: Subscriber = { filter, sink, queue: [], dropped: 0 };
    this.subscribers.push(sub);
    return () => {
      this.subscribers = this.subscribers.filter((s) => s !== sub);
    };
  }

  /**
   * Feed one inbound transport message. Non-notifications (responses, malformed
   * frames) are ignored so a channel can be attached to the same handler the
   * request/response client uses. Returns the number of subscribers reached.
   */
  ingest(raw: unknown): number {
    if (this.closed) return 0;
    if (isMcpNotification(raw)) {
      return this.dispatch({ method: raw.method, params: raw.params });
    }
    // A client that has already validated a notification hands over the parsed
    // { method, params } shape rather than the raw frame; accept it too, but
    // still reject anything with an id or an empty method so a mis-wired
    // handler cannot smuggle responses into a session inbox.
    if (isParsedEvent(raw)) {
      return this.dispatch({ method: raw.method, params: raw.params });
    }
    return 0;
  }

  /** Route an already-parsed event. Exposed for tests and direct embedding. */
  dispatch(event: McpNotification): number {
    if (this.closed) return 0;
    let reached = 0;
    for (const sub of this.subscribers) {
      let matches = false;
      try {
        matches = sub.filter(event);
      } catch {
        // A throwing filter must not take down the transport read loop; treat
        // it as a non-match for this event only.
        matches = false;
      }
      if (!matches) continue;
      reached += 1;
      this.deliver(sub, event);
    }
    return reached;
  }

  private deliver(sub: Subscriber, event: McpNotification): void {
    // Fast path: nothing queued and the sink accepts — no buffering needed.
    if (sub.queue.length === 0 && sub.sink.push(event)) {
      this.delivered += 1;
      return;
    }
    if (sub.queue.length >= this.maxQueue) {
      const dropped = sub.queue.shift();
      sub.dropped += 1;
      this.dropped += 1;
      if (dropped && this.onDrop) this.onDrop(dropped, "overflow");
    }
    sub.queue.push(event);
    this.flush(sub);
  }

  /** Try to drain a subscriber's queue into its sink; stops at first refusal. */
  private flush(sub: Subscriber): void {
    while (sub.queue.length > 0) {
      const next = sub.queue[0];
      if (next === undefined) break;
      if (!sub.sink.push(next)) break;
      sub.queue.shift();
      this.delivered += 1;
    }
  }

  /** True when every subscriber's queue is empty. */
  get drained(): boolean {
    return this.subscribers.every((s) => s.queue.length === 0);
  }

  stats(): ChannelStats {
    return {
      delivered: this.delivered,
      dropped: this.dropped,
      subscribers: this.subscribers.length,
      queued: this.subscribers.reduce((n, s) => n + s.queue.length, 0),
    };
  }

  /** Stop accepting events and drop any queued ones, reporting each. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const sub of this.subscribers) {
      for (const event of sub.queue) {
        this.dropped += 1;
        this.onDrop?.(event, "closed");
      }
      sub.queue = [];
      sub.dropped += sub.queue.length;
    }
    this.subscribers = [];
  }
}

/**
 * A sink that buffers into an array. Useful for a session inbox that renders on
 * its own tick, and for tests. `capacity` mirrors the channel's own bound so a
 * sink that refuses past its cap drives the channel's backpressure path.
 */
export class BufferedEventSink implements SessionEventSink {
  private readonly events: McpNotification[] = [];
  constructor(private readonly capacity = Number.POSITIVE_INFINITY) {}

  push(event: McpNotification): boolean {
    if (this.events.length >= this.capacity) return false;
    this.events.push(event);
    return true;
  }

  drain(): McpNotification[] {
    const out = this.events.splice(0, this.events.length);
    return out;
  }

  get size(): number {
    return this.events.length;
  }
}

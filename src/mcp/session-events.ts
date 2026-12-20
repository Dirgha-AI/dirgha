/**
 * CLI-36 production consumer: turn MCP server pushes into session events.
 *
 * `McpEventChannel` (./events.ts) routes notifications but deliberately does
 * not know what a session is. This module is the consumer that makes
 * "push into a live session" real: it subscribes to the channel, appends each
 * notification to the session transcript as a `system` entry, and reports it
 * to the host so the UI can show a notice.
 *
 * Why its own bounded queue: `Session.append` is async (write + fsync), while
 * the channel's `push` is synchronous. A burst of progress notifications can
 * therefore outrun the write path even though the channel itself is bounded.
 * The consumer keeps a second, smaller bound and drops the *oldest* queued
 * event when it is full, counting it and appending a single
 * `mcp.notification.dropped` entry so the loss is visible in the transcript
 * rather than silent. Dropping the oldest keeps the freshest state.
 *
 * Fail closed: a closed consumer refuses new events and cannot be restarted or
 * re-subscribed; an append failure is counted and dropped (never thrown into
 * the transport read loop that called `push`).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { Session, SessionEntry } from "../context/session.js";
import {
  McpEventChannel,
  type McpNotification,
  type SessionEventSink,
} from "./events.js";

/** Why a notification never reached the session. */
export type McpDropReason = "overflow" | "closed" | "error";

export interface McpSessionConsumerOptions {
  channel: McpEventChannel;
  /** Append-only session log (or a fake in tests). */
  session: Pick<Session, "append">;
  /**
   * Maximum queued notifications while an append is in flight. Default 64:
   * enough for a progress burst, small enough that a wedged disk cannot grow
   * memory without limit.
   */
  maxQueue?: number;
  /** Telemetry hook fired once per drop. */
  onDrop?: (event: McpNotification, reason: McpDropReason) => void;
  /** Called after an event is durably appended (UI notice hook). */
  onNotice?: (notice: McpNotification) => void;
  /** Injected clock so transcript timestamps are deterministic in tests. */
  now?: () => Date;
}

export interface McpSessionConsumerStats {
  delivered: number;
  dropped: number;
  queued: number;
  errors: number;
  subscribed: boolean;
}

/** Default per-consumer bound; see the module comment for the rationale. */
export const MCP_SESSION_QUEUE_LIMIT = 64;

/** Event name used for both notice and drop entries in the transcript. */
export const MCP_NOTIFICATION_EVENT = "mcp.notification";
export const MCP_DROP_EVENT = "mcp.notification.dropped";

export class McpSessionConsumer implements SessionEventSink {
  private readonly channel: McpEventChannel;
  private readonly session: Pick<Session, "append">;
  private readonly maxQueue: number;
  private readonly onDrop?: McpSessionConsumerOptions["onDrop"];
  private readonly onNotice?: McpSessionConsumerOptions["onNotice"];
  private readonly now: () => Date;

  private readonly queue: McpNotification[] = [];
  private delivered = 0;
  private dropped = 0;
  private errors = 0;
  private unreportedDrops = 0;
  private unsubscribe: (() => void) | undefined;
  private flushing = false;
  private closed = false;
  private idleWaiters: Array<() => void> = [];

  constructor(opts: McpSessionConsumerOptions) {
    this.channel = opts.channel;
    this.session = opts.session;
    this.maxQueue = Math.max(1, opts.maxQueue ?? MCP_SESSION_QUEUE_LIMIT);
    this.onDrop = opts.onDrop;
    this.onNotice = opts.onNotice;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Subscribe to the channel. Throws when already started or closed: a second
   * subscription would double-append every notice, and a closed consumer has
   * no session to write to.
   */
  start(): void {
    if (this.closed) throw new Error("McpSessionConsumer is closed");
    if (this.unsubscribe) throw new Error("McpSessionConsumer already started");
    this.unsubscribe = this.channel.subscribe(this);
  }

  /** Channel sink entry point. Always non-throwing, per the channel contract. */
  push(event: McpNotification): boolean {
    if (this.closed) return false;
    if (this.queue.length >= this.maxQueue) {
      const oldest = this.queue.shift();
      if (oldest) {
        this.dropped += 1;
        this.unreportedDrops += 1;
        this.onDrop?.(oldest, "overflow");
      }
    }
    this.queue.push(event);
    this.scheduleFlush();
    return true;
  }

  /** Resolves once every accepted event has been appended (or dropped). */
  whenIdle(): Promise<void> {
    if (!this.flushing && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  stats(): McpSessionConsumerStats {
    return {
      delivered: this.delivered,
      dropped: this.dropped,
      queued: this.queue.length,
      errors: this.errors,
      subscribed: this.unsubscribe !== undefined,
    };
  }

  /**
   * Unsubscribe and drop anything still queued, counting each drop as
   * `"closed"`. Synchronous so a session-end path can call it from a
   * non-async teardown; an append already in flight is allowed to finish.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    unsubscribe?.();
    for (const event of this.queue) {
      this.dropped += 1;
      this.onDrop?.(event, "closed");
    }
    this.queue.length = 0;
    this.notifyIdle();
  }

  private scheduleFlush(): void {
    if (this.flushing) return;
    this.flushing = true;
    void this.flush();
  }

  private async flush(): Promise<void> {
    try {
      // Shift *before* awaiting so the in-flight event is not counted as
      // queued (and cannot be displaced by the overflow path, which would
      // then remove the wrong event).
      while (this.queue.length > 0) {
        const event = this.queue.shift();
        if (!event) break;
        try {
          await this.session.append(this.entryFor(event, this.now()));
          this.delivered += 1;
          this.onNotice?.(event);
        } catch {
          // A full disk must not spin the transport: count the failure, drop
          // this one event, and keep draining the rest of the burst.
          this.errors += 1;
          this.dropped += 1;
          this.unreportedDrops += 1;
          this.onDrop?.(event, "error");
        }
      }
      await this.reportDrops();
    } catch {
      this.errors += 1;
    } finally {
      this.flushing = false;
      if (this.queue.length > 0 && !this.closed) this.scheduleFlush();
      else if (this.queue.length === 0) this.notifyIdle();
    }
  }

  /** Append one transcript entry summarising drops since the last report. */
  private async reportDrops(): Promise<void> {
    if (this.unreportedDrops === 0) return;
    const count = this.unreportedDrops;
    // Reset first so a failing append cannot re-enter this path forever.
    this.unreportedDrops = 0;
    try {
      await this.session.append({
        type: "system",
        ts: this.now().toISOString(),
        event: MCP_DROP_EVENT,
        data: { count },
      });
    } catch {
      this.errors += 1;
    }
  }

  private entryFor(event: McpNotification, at: Date): SessionEntry {
    return {
      type: "system",
      ts: at.toISOString(),
      event: MCP_NOTIFICATION_EVENT,
      // Keep the server-defined envelope intact; the transcript is not the
      // place to reinterpret someone else's payload.
      data: { method: event.method, params: event.params },
    };
  }

  private notifyIdle(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

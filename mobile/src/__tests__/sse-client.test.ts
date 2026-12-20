import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_INITIAL_RECONNECT_MS,
  MAX_RECONNECT_DELAY_MS,
  SseClient,
  sseEventCursor,
  sseEventKey,
  type SseConnectRequest,
  type SseEvent,
  type SseStatus,
  type SseStatusDetail,
  type SseTransport,
  type SseTransportHandlers,
} from "../sse";

class FakeTransport implements SseTransport {
  requests: SseConnectRequest[] = [];
  handlers: SseTransportHandlers[] = [];
  closed: boolean[] = [];
  autoOpen = true;

  open(request: SseConnectRequest, handlers: SseTransportHandlers) {
    this.requests.push({ ...request });
    const index = this.handlers.length;
    this.handlers.push(handlers);
    this.closed.push(false);
    if (this.autoOpen) handlers.onOpen();
    return {
      close: () => {
        this.closed[index] = true;
      },
    };
  }

  get lastHandlers(): SseTransportHandlers | undefined {
    return this.handlers[this.handlers.length - 1];
  }

  emit(event: SseEvent) {
    this.lastHandlers?.onEvent(event);
  }

  fail(error?: unknown) {
    this.lastHandlers?.onError(error ?? new Error("dropped"));
  }

  closeFromServer() {
    this.lastHandlers?.onClose?.();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SseClient reconnect and Last-Event-ID", () => {
  it("sends Last-Event-ID on reconnect and drops replayed events", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const events: SseEvent[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      onEvent: (event) => events.push(event),
    });

    client.start();
    expect(transport.requests[0]).toEqual({ url: "/events", lastEventId: null });
    transport.emit({ id: "e-1", data: "one" });
    transport.emit({ id: "e-2", data: "two" });
    expect(client.getLastEventId()).toBe("e-2");

    transport.fail();
    expect(client.getStatus()).toBe("reconnecting");
    expect(client.getStatusDetail()).toEqual({ attempt: 1, delayMs: DEFAULT_INITIAL_RECONNECT_MS });
    vi.advanceTimersByTime(DEFAULT_INITIAL_RECONNECT_MS - 1);
    expect(transport.requests).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[1]).toEqual({ url: "/events", lastEventId: "e-2" });
    expect(client.getStatus()).toBe("open");

    transport.emit({ id: "e-1", data: "one" });
    transport.emit({ id: "e-2", data: "two" });
    transport.emit({ id: "e-3", data: "three" });
    expect(events.map((event) => event.id)).toEqual(["e-1", "e-2", "e-3"]);
    expect(client.getLastEventId()).toBe("e-3");
    expect(client.getStats().duplicatesDropped).toBe(2);
  });

  it("dedupes by explicit cursor and by cursor/id inside the JSON payload", () => {
    const transport = new FakeTransport();
    const events: SseEvent[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      onEvent: (event) => events.push(event),
    });
    client.start();

    transport.emit({ cursor: "c-1", data: "first" });
    transport.emit({ cursor: "c-1", data: "first" });
    transport.emit({ data: '{"cursor":"c-2","status":"running"}' });
    transport.emit({ data: '{"cursor":"c-2","status":"running"}' });
    transport.emit({ data: '{"id":42,"status":"succeeded"}' });
    transport.emit({ data: '{"id":42,"status":"succeeded"}' });
    // Events without any id/cursor are never suppressed.
    transport.emit({ data: "plain-1" });
    transport.emit({ data: "plain-1" });

    expect(events.map((event) => event.data)).toEqual([
      "first",
      '{"cursor":"c-2","status":"running"}',
      '{"id":42,"status":"succeeded"}',
      "plain-1",
      "plain-1",
    ]);
    expect(client.getLastEventId()).toBe("42");
    expect(client.getStats().duplicatesDropped).toBe(3);
    expect(sseEventCursor({ data: '{"cursor":"z"}' })).toBe("z");
    expect(sseEventKey({ data: "not json" })).toBeNull();
  });

  it("bounds exponential backoff below two seconds on quick failures", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.autoOpen = false;
    const delays: number[] = [];
    const statuses: SseStatus[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      backoff: { maxAttempts: 5 },
      onStatus: (status, detail?: SseStatusDetail) => {
        statuses.push(status);
        if (status === "reconnecting" && detail?.delayMs !== undefined) {
          delays.push(detail.delayMs);
        }
      },
    });

    client.start();
    for (let i = 0; i < 5; i += 1) {
      transport.fail();
      const delay = delays[delays.length - 1];
      expect(delay).toBeLessThan(2000);
      expect(delay).toBeLessThanOrEqual(MAX_RECONNECT_DELAY_MS);
      vi.advanceTimersByTime(delay);
    }
    expect(delays).toEqual([250, 500, 1000, 1500, 1500]);
    expect(delays.every((delay) => delay < 2000)).toBe(true);

    // Sixth failure exceeds maxAttempts and stops retrying.
    transport.fail();
    expect(client.getStatus()).toBe("closed");
    const requestsAtGiveUp = transport.requests.length;
    vi.advanceTimersByTime(10_000);
    expect(transport.requests).toHaveLength(requestsAtGiveUp);
    expect(statuses).toContain("reconnecting");
  });

  it("reconnects within 2s after a quick open/close failure and resets backoff", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = new SseClient({ url: "/events", transport });
    client.start();
    expect(transport.requests).toHaveLength(1);

    const failedAt = Date.now();
    transport.closeFromServer();
    expect(client.getStatus()).toBe("reconnecting");
    expect(client.getStatusDetail()).toEqual({ attempt: 1, delayMs: 250 });
    vi.advanceTimersByTime(249);
    expect(transport.requests).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(transport.requests).toHaveLength(2);
    expect(Date.now() - failedAt).toBe(250);
    expect(Date.now() - failedAt).toBeLessThan(2000);
    expect(client.getStatus()).toBe("open");

    // A quick failure after a successful open starts at the base delay again.
    transport.closeFromServer();
    expect(client.getStatusDetail()).toEqual({ attempt: 1, delayMs: 250 });
    vi.advanceTimersByTime(250);
    expect(transport.requests).toHaveLength(3);
    expect(client.getStatus()).toBe("open");
  });

  it("clamps a server retry hint to the same <2s ceiling", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = new SseClient({ url: "/events", transport });
    client.start();
    transport.emit({ id: "1", data: "x", retryMs: 60_000 });
    transport.fail();
    expect(client.getStatusDetail()).toEqual({ attempt: 1, delayMs: MAX_RECONNECT_DELAY_MS });
    vi.advanceTimersByTime(MAX_RECONNECT_DELAY_MS);
    expect(transport.requests).toHaveLength(2);
  });

  it("handles transports that fail synchronously while opening", () => {
    vi.useFakeTimers();
    const failing: SseTransport = {
      open(_request, handlers) {
        handlers.onError(new Error("immediate failure"));
        return { close: () => {} };
      },
    };
    const client = new SseClient({ url: "/events", transport: failing });
    client.start();
    expect(client.getStatus()).toBe("reconnecting");
    expect(client.getStatusDetail()?.delayMs).toBe(250);
    client.stop();
  });

  it("keeps the dedupe window bounded", () => {
    const transport = new FakeTransport();
    const events: SseEvent[] = [];
    const client = new SseClient({
      url: "/events",
      transport,
      maxSeenIds: 2,
      onEvent: (event) => events.push(event),
    });
    client.start();
    transport.emit({ id: "1", data: "one" });
    transport.emit({ id: "2", data: "two" });
    transport.emit({ id: "3", data: "three" });
    // "1" fell out of the bounded window and is accepted again; "2"/"3" still dedupe.
    transport.emit({ id: "3", data: "three" });
    transport.emit({ id: "1", data: "one" });
    expect(events.map((event) => event.id)).toEqual(["1", "2", "3", "1"]);
  });
});

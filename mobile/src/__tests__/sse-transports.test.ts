import { describe, expect, it, vi } from "vitest";
import {
  appendLastEventId,
  createEventSourceTransport,
  createFetchSseTransport,
  createSseParser,
  type EventSourceLike,
  type FetchLike,
  type FetchLikeInit,
  type FetchLikeResponse,
  type SseEvent,
} from "../sse";

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function streamResponse(chunks: Uint8Array[]): FetchLikeResponse {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    body: body as unknown as NonNullable<FetchLikeResponse["body"]>,
  };
}

describe("SSE parser", () => {
  it("parses split chunks, CRLF, comments, multiline data, id, event and retry", () => {
    const parser = createSseParser();
    const events: SseEvent[] = [];
    events.push(
      ...parser.push(": keep-alive\r\n\r\nid: 1\r\nevent: run.status\r\ndata: {\"a\":1}\r\n\r\n"),
    );
    events.push(...parser.push("id: 2\ndata: line one\ndata: line two\nretry: 400\n"));
    events.push(...parser.push("\n"));
    events.push(...parser.end());
    expect(events).toEqual([
      { id: "1", event: "run.status", data: '{"a":1}' },
      { id: "2", data: "line one\nline two", retryMs: 400 },
    ]);
  });

  it("handles a field without a colon and ignores malformed retry values", () => {
    const parser = createSseParser();
    const events = parser.push("data\ndata:ok\nretry: nope\n\n");
    expect(events).toEqual([{ data: "\nok" }]);
  });
});

describe("fetch stream transport", () => {
  it("sends Last-Event-ID and delivers parsed events from the response stream", async () => {
    const calls: Array<{ input: string; init: FetchLikeInit }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ input, init });
      return streamResponse([
        encode("id: 10\nevent: run.status\ndata: {\"id\":\"r1\",\"status\":\"running\"}\n\n"),
        encode("id: 11\ndata: hello\n\n"),
      ]);
    };
    const transport = createFetchSseTransport({ fetchImpl });
    const events: SseEvent[] = [];
    let opened = 0;
    let closedFromServer = 0;
    const errors: unknown[] = [];

    transport.open(
      { url: "https://dirgha.test/events", lastEventId: "9" },
      {
        onOpen: () => {
          opened += 1;
        },
        onEvent: (event) => events.push(event),
        onError: (error) => errors.push(error),
        onClose: () => {
          closedFromServer += 1;
        },
      },
    );

    await vi.waitFor(() => {
      expect(events).toHaveLength(2);
      expect(closedFromServer).toBe(1);
    });
    expect(opened).toBe(1);
    expect(errors).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe("https://dirgha.test/events");
    expect(calls[0].init.method).toBe("GET");
    expect(calls[0].init.headers).toEqual({
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      "Last-Event-ID": "9",
    });
    expect(events[0]).toEqual({
      id: "10",
      event: "run.status",
      data: '{"id":"r1","status":"running"}',
    });
    expect(events[1]).toEqual({ id: "11", data: "hello" });
  });

  it("reports non-2xx responses as errors without opening", async () => {
    const fetchImpl: FetchLike = async () => ({ ok: false, status: 503, body: null });
    const transport = createFetchSseTransport({ fetchImpl });
    const errors: unknown[] = [];
    let opened = 0;
    transport.open(
      { url: "/events", lastEventId: null },
      {
        onOpen: () => {
          opened += 1;
        },
        onEvent: () => {},
        onError: (error) => errors.push(error),
      },
    );
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(opened).toBe(0);
    expect(String((errors[0] as Error).message)).toContain("503");
  });

  it("falls back to response.text() when no stream body is available", async () => {
    const fetchImpl: FetchLike = async () => ({
      ok: true,
      status: 200,
      body: null,
      text: async () => "id: t1\ndata: buffered\n\n",
    });
    const transport = createFetchSseTransport({ fetchImpl });
    const events: SseEvent[] = [];
    transport.open(
      { url: "/events", lastEventId: null },
      {
        onOpen: () => {},
        onEvent: (event) => events.push(event),
        onError: () => {},
      },
    );
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ id: "t1", data: "buffered" });
  });

  it("aborts the fetch and suppresses errors after close", async () => {
    let aborted = false;
    const fetchImpl: FetchLike = async (_input, init) => {
      init.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<FetchLikeResponse>(() => {});
    };
    const transport = createFetchSseTransport({ fetchImpl });
    const connection = transport.open(
      { url: "/events", lastEventId: null },
      { onOpen: () => {}, onEvent: () => {}, onError: () => {} },
    );
    connection.close();
    expect(aborted).toBe(true);
  });
});

describe("EventSource transport", () => {
  class FakeEventSource implements EventSourceLike {
    static instances: FakeEventSource[] = [];
    url: string;
    closed = false;
    listeners = new Map<string, Set<(event: unknown) => void>>();

    constructor(url: string) {
      this.url = url;
      FakeEventSource.instances.push(this);
    }

    addEventListener(type: string, listener: (event: unknown) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    }

    removeEventListener(type: string, listener: (event: unknown) => void) {
      this.listeners.get(type)?.delete(listener);
    }

    close() {
      this.closed = true;
    }

    emit(type: string, event: unknown) {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }

  it("passes the resume cursor as a query parameter and forwards events", () => {
    FakeEventSource.instances = [];
    const transport = createEventSourceTransport({
      EventSourceImpl: FakeEventSource,
      eventNames: ["run.status"],
    });
    const events: SseEvent[] = [];
    let opened = 0;
    let errors = 0;
    const connection = transport.open(
      { url: "/events?stream=1", lastEventId: "42" },
      {
        onOpen: () => {
          opened += 1;
        },
        onEvent: (event) => events.push(event),
        onError: () => {
          errors += 1;
        },
      },
    );
    const source = FakeEventSource.instances[0];
    expect(source.url).toBe("/events?stream=1&lastEventId=42");
    source.emit("open", {});
    source.emit("message", { data: "hello", lastEventId: "43", type: "message" });
    source.emit("run.status", { data: "status", lastEventId: "44", type: "run.status" });
    source.emit("error", new Error("boom"));
    expect(opened).toBe(1);
    expect(errors).toBe(1);
    expect(events).toEqual([
      { data: "hello", id: "43" },
      { data: "status", id: "44", event: "run.status" },
    ]);
    connection.close();
    expect(source.closed).toBe(true);
    expect(appendLastEventId("https://dirgha.test/events", null)).toBe(
      "https://dirgha.test/events",
    );
    expect(appendLastEventId("https://dirgha.test/events", "a b")).toBe(
      "https://dirgha.test/events?lastEventId=a+b",
    );
  });

  it("reports an error when EventSource is unavailable", async () => {
    const original = globalThis.EventSource;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (globalThis as any).EventSource;
    try {
      const transport = createEventSourceTransport();
      const errors: unknown[] = [];
      transport.open(
        { url: "/events", lastEventId: null },
        { onOpen: () => {}, onEvent: () => {}, onError: (error) => errors.push(error) },
      );
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(String((errors[0] as Error).message)).toContain("unavailable");
    } finally {
      if (original) globalThis.EventSource = original;
    }
  });
});

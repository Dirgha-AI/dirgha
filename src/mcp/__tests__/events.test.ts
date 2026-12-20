/**
 * CLI-36: MCP event channels / server push into a live session.
 *
 * Drives a real McpServer over the in-process loopback transport (no
 * subprocess, no sockets) and asserts the client's notification stream feeds an
 * McpEventChannel, which routes to session sinks with topic filtering and
 * bounded backpressure.
 */

import { describe, expect, it } from "vitest";
import { DefaultMcpClient } from "../client.js";
import { McpServer, createLoopbackTransportPair } from "../server.js";
import {
  BufferedEventSink,
  McpEventChannel,
  isMcpNotification,
  type McpNotification,
} from "../events.js";

/** Let queued microtasks (the loopback hop) drain. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function livePair(): Promise<{ server: McpServer; client: DefaultMcpClient }> {
  const [a, b] = createLoopbackTransportPair();
  const server = new McpServer(a);
  const client = new DefaultMcpClient(b);
  await client.initialize();
  return { server, client };
}

describe("McpEventChannel", () => {
  it("delivers server pushes to a subscribed session", async () => {
    const { server, client } = await livePair();
    const channel = new McpEventChannel();
    const sink = new BufferedEventSink();
    channel.subscribe(sink);
    client.onNotification((event) => channel.ingest(event));

    await server.notify("notifications/resources/updated", { uri: "dirgha://x" });
    await tick();

    const events = sink.drain();
    expect(events).toHaveLength(1);
    expect(events[0]?.method).toBe("notifications/resources/updated");
    expect(events[0]?.params).toEqual({ uri: "dirgha://x" });
  });

  it("routes only matching topics to a filtered subscriber", async () => {
    const { server, client } = await livePair();
    const channel = new McpEventChannel();
    const tools = new BufferedEventSink();
    const resources = new BufferedEventSink();
    channel.subscribe(
      tools,
      (e: McpNotification) => e.method === "notifications/tools/list_changed",
    );
    channel.subscribe(
      resources,
      (e: McpNotification) => e.method.startsWith("notifications/resources/"),
    );
    client.onNotification((event) => channel.ingest(event));

    await server.notify("notifications/tools/list_changed");
    await server.notify("notifications/resources/updated", { uri: "a" });
    await tick();

    expect(tools.drain().map((e) => e.method)).toEqual([
      "notifications/tools/list_changed",
    ]);
    expect(resources.drain().map((e) => e.method)).toEqual([
      "notifications/resources/updated",
    ]);
  });

  it("stops delivering after unsubscribe", async () => {
    const { server, client } = await livePair();
    const channel = new McpEventChannel();
    const sink = new BufferedEventSink();
    const unsubscribe = channel.subscribe(sink);
    client.onNotification((event) => channel.ingest(event));

    await server.notify("notifications/message", { level: "info" });
    await tick();
    unsubscribe();
    await server.notify("notifications/message", { level: "warn" });
    await tick();

    expect(sink.drain()).toHaveLength(1);
  });

  it("ignores responses and malformed frames", () => {
    const channel = new McpEventChannel();
    const sink = new BufferedEventSink();
    channel.subscribe(sink);
    expect(channel.ingest({ jsonrpc: "2.0", id: 1, result: {} })).toBe(0);
    expect(channel.ingest({ jsonrpc: "2.0", method: "", id: undefined })).toBe(0);
    expect(channel.ingest("nonsense")).toBe(0);
  });

  it("drops the oldest event and counts it when a consumer overflows", () => {
    const drops: string[] = [];
    const channel = new McpEventChannel({
      maxQueue: 2,
      onDrop: (event) => drops.push(event.method),
    });
    // Capacity 1 sink that never drains drives the queue path.
    const sink = new BufferedEventSink(1);
    channel.subscribe(sink);
    for (let i = 0; i < 5; i += 1) {
      channel.dispatch({ method: `event-${i}` });
    }
    const stats = channel.stats();
    expect(stats.dropped).toBeGreaterThan(0);
    expect(drops.length).toBeGreaterThan(0);
    // The sink still holds at most its capacity plus the one queued behind it.
    expect(sink.size).toBeLessThanOrEqual(1);
  });

  it("refuses to subscribe once closed and reports closed drops", () => {
    const channel = new McpEventChannel();
    const sink = new BufferedEventSink();
    channel.subscribe(sink);
    channel.close();
    expect(() => channel.subscribe(new BufferedEventSink())).toThrow(/closed/);
    expect(channel.ingest({ jsonrpc: "2.0", method: "x" })).toBe(0);
  });

  it("recognises a well-formed notification envelope", () => {
    expect(isMcpNotification({ jsonrpc: "2.0", method: "a" })).toBe(true);
    expect(isMcpNotification({ jsonrpc: "2.0", method: "a", id: 1 })).toBe(false);
    expect(isMcpNotification({ jsonrpc: "2.0" })).toBe(false);
  });
});

describe("client notification stream", () => {
  it("fans out every push to each subscriber in order", async () => {
    const { server, client } = await livePair();
    const a: string[] = [];
    const b: string[] = [];
    client.onNotification((e) => a.push(e.method));
    client.onNotification((e) => b.push(e.method));

    await server.notify("one");
    await server.notify("two");
    await tick();

    expect(a).toEqual(["one", "two"]);
    expect(b).toEqual(["one", "two"]);
  });

  it("isolates a throwing subscriber from the others", async () => {
    const { server, client } = await livePair();
    const seen: string[] = [];
    client.onNotification(() => {
      throw new Error("subscriber boom");
    });
    client.onNotification((e) => seen.push(e.method));

    await server.notify("survivor");
    await tick();

    expect(seen).toEqual(["survivor"]);
  });
});

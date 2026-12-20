/**
 * CLI-36: the production consumer that carries MCP pushes into a session.
 *
 * Drives a real `McpServer` over the in-process loopback transport, the
 * `McpEventChannel` from ./events.ts, and `McpSessionConsumer` writing into a
 * fake session log. No sockets or subprocesses.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { DefaultMcpClient } from "../client.js";
import { McpServer, createLoopbackTransportPair } from "../server.js";
import { McpEventChannel } from "../events.js";
import {
  MCP_DROP_EVENT,
  MCP_NOTIFICATION_EVENT,
  McpSessionConsumer,
} from "../session-events.js";
import type { SessionEntry } from "../../context/session.js";

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Minimal append-only session fake; records entries in order. */
function fakeSession(
  append: (entry: SessionEntry) => Promise<void> = async () => {},
): { entries: SessionEntry[]; append: (entry: SessionEntry) => Promise<void> } {
  const entries: SessionEntry[] = [];
  return {
    entries,
    async append(entry: SessionEntry): Promise<void> {
      await append(entry);
      entries.push(entry);
    },
  };
}

async function livePair(): Promise<{ server: McpServer; client: DefaultMcpClient }> {
  const [a, b] = createLoopbackTransportPair();
  const server = new McpServer(a);
  const client = new DefaultMcpClient(b);
  await client.initialize();
  return { server, client };
}

describe("McpSessionConsumer", () => {
  it("appends a server notification to the live session", async () => {
    const { server, client } = await livePair();
    const session = fakeSession();
    const notices: string[] = [];
    const consumer = new McpSessionConsumer({
      channel: new McpEventChannel(),
      session,
      now: () => new Date("2026-12-20T00:00:00.000Z"),
      onNotice: (event) => notices.push(event.method),
    });
    consumer.start();
    client.onNotification((event) => {
      consumer.push(event);
    });

    await server.notify("notifications/resources/updated", { uri: "dirgha://x" });
    await tick();
    await consumer.whenIdle();

    expect(session.entries).toHaveLength(1);
    const [entry] = session.entries;
    expect(entry?.type).toBe("system");
    if (entry?.type === "system") {
      expect(entry.event).toBe(MCP_NOTIFICATION_EVENT);
      expect(entry.ts).toBe("2026-12-20T00:00:00.000Z");
      expect(entry.data).toEqual({
        method: "notifications/resources/updated",
        params: { uri: "dirgha://x" },
      });
    }
    expect(notices).toEqual(["notifications/resources/updated"]);
    expect(consumer.stats()).toMatchObject({ delivered: 1, dropped: 0, subscribed: true });
    consumer.close();
  });

  it("drops the oldest event and reports the count on a burst past the bound", async () => {
    const channel = new McpEventChannel({ maxQueue: 1_000 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const session = fakeSession(async () => {
      if (first) {
        first = false;
        await gate; // hold the first append so the rest of the burst queues
      }
    });
    const consumer = new McpSessionConsumer({
      channel,
      session,
      maxQueue: 3,
      now: () => new Date("2026-12-20T00:00:00.000Z"),
    });
    consumer.start();

    for (let i = 0; i < 10; i += 1) channel.dispatch({ method: `event-${i}` });

    // First event is in flight; the queue keeps only the newest three.
    expect(consumer.stats()).toMatchObject({ queued: 3, dropped: 6 });

    release();
    await consumer.whenIdle();

    const methods = session.entries
      .filter((e) => e.type === "system" && e.event === MCP_NOTIFICATION_EVENT)
      .map((e) => (e.type === "system" ? (e.data?.method as string) : ""));
    expect(methods).toEqual(["event-0", "event-7", "event-8", "event-9"]);

    const dropEntry = session.entries.find(
      (e) => e.type === "system" && e.event === MCP_DROP_EVENT,
    );
    expect(dropEntry?.type).toBe("system");
    if (dropEntry?.type === "system") {
      expect(dropEntry.data).toEqual({ count: 6 });
    }
    expect(consumer.stats()).toMatchObject({ delivered: 4, dropped: 6, queued: 0 });
    consumer.close();
  });

  it("unsubscribes on session end and leaves no listener", async () => {
    const { server, client } = await livePair();
    const session = fakeSession();
    const channel = new McpEventChannel();
    const consumer = new McpSessionConsumer({ channel, session });
    consumer.start();
    client.onNotification((event) => {
      consumer.push(event);
    });

    await server.notify("first");
    await tick();
    await consumer.whenIdle();
    expect(session.entries).toHaveLength(1);

    consumer.close();
    expect(channel.stats().subscribers).toBe(0);
    expect(consumer.stats().subscribed).toBe(false);

    await server.notify("second");
    await tick();
    expect(session.entries).toHaveLength(1);
  });

  it("refuses to restart once closed", () => {
    const consumer = new McpSessionConsumer({
      channel: new McpEventChannel(),
      session: fakeSession(),
    });
    consumer.close();
    expect(() => consumer.start()).toThrow(/closed/);
  });

  it("counts an append failure instead of throwing into the transport", async () => {
    const session = fakeSession(async () => {
      throw new Error("disk full");
    });
    const errors: string[] = [];
    const consumer = new McpSessionConsumer({
      channel: new McpEventChannel(),
      session,
      onDrop: (_event, reason) => errors.push(reason),
    });
    consumer.start();

    expect(() => consumer.push({ method: "one" })).not.toThrow();
    await consumer.whenIdle();

    expect(consumer.stats().delivered).toBe(0);
    expect(consumer.stats().dropped).toBe(1);
    expect(consumer.stats().errors).toBeGreaterThanOrEqual(1);
    expect(errors).toEqual(["error"]);
    consumer.close();
  });
});

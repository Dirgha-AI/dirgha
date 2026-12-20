import { describe, expect, it } from "vitest";
import { ManualConnectivity } from "../outbox/connectivity";
import { Outbox } from "../outbox/outbox";
import { MemoryOutboxStorage } from "../outbox/storage";
import type { OutboxSendRequest, OutboxTransport } from "../outbox/types";

/**
 * Airplane-mode end-to-end simulation: one connectivity switch, one transport
 * that refuses to work while offline, real queue/storage/backoff code.
 */
function createAirplaneHarness(options: { failOn?: (request: OutboxSendRequest, index: number) => boolean } = {}) {
  let now = 1_000_000;
  const connectivity = new ManualConnectivity(false);
  const storage = new MemoryOutboxStorage();
  const delivered: OutboxSendRequest[] = [];
  let attempted = 0;
  const transport: OutboxTransport = {
    async send(request) {
      attempted += 1;
      if (!connectivity.isOnline()) throw new Error("airplane mode: network unreachable");
      if (options.failOn?.(request, attempted - 1)) throw new Error("airplane mode: connection dropped");
      delivered.push(request);
      return { status: 200, body: { delivered: request.itemId } };
    },
  };
  let keyCounter = 0;
  const outbox = new Outbox({
    storage,
    transport,
    connectivity,
    now: () => now,
    createIdempotencyKey: () => `key-${++keyCounter}`,
  });
  return {
    outbox,
    storage,
    connectivity,
    delivered,
    attempted: () => attempted,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("airplane-mode end-to-end", () => {
  it("queues prompts and approvals offline and replays them all on reconnect", async () => {
    const harness = createAirplaneHarness();
    await harness.outbox.enqueue({ kind: "prompt", method: "POST", url: "/api/runs", body: { text: "one" } });
    await harness.outbox.enqueue({
      kind: "approval",
      method: "POST",
      url: "/api/approvals/9",
      body: { decision: "approve" },
      baseVersion: 2,
      ttlMs: 60 * 60 * 1_000,
    });
    await harness.outbox.enqueue({ kind: "prompt", method: "POST", url: "/api/runs", body: { text: "two" } });

    const offlineDrain = await harness.outbox.drain();
    expect(offlineDrain.offline).toBe(true);
    expect(harness.attempted()).toBe(0);
    expect(harness.delivered).toEqual([]);
    expect(await harness.outbox.pending()).toHaveLength(3);

    harness.connectivity.setOnline(true);
    const replay = await harness.outbox.drain();
    expect(replay.acked).toBe(3);
    expect(harness.delivered.map((request) => request.body)).toEqual([
      { text: "one" },
      { decision: "approve" },
      { text: "two" },
    ]);
    expect(harness.delivered.map((request) => request.idempotencyKey)).toEqual([
      "key-1",
      "key-2",
      "key-3",
    ]);
    expect(await harness.outbox.pending()).toEqual([]);
  });

  it("resumes after a mid-replay connection drop without resending", async () => {
    const harness = createAirplaneHarness({ failOn: (_request, index) => index === 1 });
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "a" } });
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "b" } });
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "c" } });

    harness.connectivity.setOnline(true);
    const first = await harness.outbox.drain();
    expect(first.retried).toBe(1);
    expect(first.stoppedOn).toBe("retry");
    expect(harness.delivered.map((request) => request.body)).toEqual([{ text: "a" }]);

    harness.advance(1_000);
    const second = await harness.outbox.drain();
    expect(second.acked).toBe(2);
    expect(harness.delivered.map((request) => request.body)).toEqual([
      { text: "a" },
      { text: "b" },
      { text: "c" },
    ]);
    const keys = harness.delivered.map((request) => request.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps a conflicting approval parked while later prompts go through", async () => {
    const harness = createAirplaneHarness();
    await harness.outbox.enqueue({
      kind: "approval",
      method: "POST",
      url: "/api/approvals/1",
      body: { decision: "deny" },
    });
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "after" } });

    // Replace the transport behaviour for this run: first call 409, second 200.
    const responses = [
      { status: 409, body: { version: 5, current: { status: "approved" } } },
      { status: 200, body: {} },
    ];
    const outbox = new Outbox({
      storage: harness.storage,
      connectivity: harness.connectivity,
      now: () => 1_000_000,
      transport: {
        async send() {
          return responses.shift() ?? { status: 200 };
        },
      },
    });
    harness.connectivity.setOnline(true);
    const result = await outbox.drain();
    expect(result.conflicts).toBe(1);
    expect(result.acked).toBe(1);
    expect(await outbox.conflicts()).toHaveLength(1);
  });

  it("drops an approval that expired during a long flight", async () => {
    const harness = createAirplaneHarness();
    await harness.outbox.enqueue({
      kind: "approval",
      method: "POST",
      url: "/api/approvals/2",
      body: { decision: "approve" },
      ttlMs: 500,
    });
    harness.advance(501);
    harness.connectivity.setOnline(true);
    const result = await harness.outbox.drain();
    expect(result.expired).toBe(1);
    expect(harness.delivered).toEqual([]);
  });

  it("start() replays automatically on reconnect and stop() detaches", async () => {
    const harness = createAirplaneHarness();
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "auto" } });
    const stop = harness.outbox.start();

    harness.connectivity.setOnline(true);
    const replay = await harness.outbox.drain();
    expect(replay.acked).toBe(1);
    expect(harness.delivered).toHaveLength(1);

    stop();
    await harness.outbox.enqueue({ method: "POST", url: "/api/runs", body: { text: "manual" } });
    harness.connectivity.setOnline(false);
    harness.connectivity.setOnline(true);
    await Promise.resolve();
    expect(harness.delivered).toHaveLength(1);

    await harness.outbox.drain();
    expect(harness.delivered).toHaveLength(2);
  });
});

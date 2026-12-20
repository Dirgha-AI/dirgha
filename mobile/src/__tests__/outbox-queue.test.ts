import { describe, expect, it } from "vitest";
import { ManualConnectivity } from "../outbox/connectivity";
import { Outbox, type OutboxEvent, type OutboxOptions } from "../outbox/outbox";
import { MemoryOutboxStorage } from "../outbox/storage";
import type { OutboxHttpResponse, OutboxSendRequest, OutboxTransport } from "../outbox/types";

interface Harness {
  outbox: Outbox;
  storage: MemoryOutboxStorage;
  connectivity: ManualConnectivity;
  sent: OutboxSendRequest[];
  events: OutboxEvent[];
  respond: (...responses: Array<OutboxHttpResponse | Error>) => void;
  advance: (ms: number) => void;
  now: () => number;
}

function createHarness(overrides: Partial<OutboxOptions> = {}): Harness {
  let now = 1_000_000;
  const storage = new MemoryOutboxStorage();
  const connectivity = new ManualConnectivity(true);
  const sent: OutboxSendRequest[] = [];
  const responses: Array<OutboxHttpResponse | Error> = [];
  const events: OutboxEvent[] = [];
  let keyCounter = 0;
  const transport: OutboxTransport = {
    async send(request) {
      sent.push(request);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? { status: 200, body: { ok: true } };
    },
  };
  const outbox = new Outbox({
    storage,
    transport,
    connectivity,
    now: () => now,
    createIdempotencyKey: () => `key-${++keyCounter}`,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return {
    outbox,
    storage,
    connectivity,
    sent,
    events,
    respond: (...next) => {
      responses.push(...next);
    },
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

const prompt = (text: string) => ({ method: "POST", url: "/api/runs", body: { text }, kind: "prompt" });

describe("offline enqueue and replay", () => {
  it("keeps requests queued while offline and sends nothing", async () => {
    const harness = createHarness();
    harness.connectivity.setOnline(false);
    const result = await harness.outbox.enqueue(prompt("hello"));

    expect(result.status).toBe("queued");
    const drain = await harness.outbox.drain();
    expect(drain.offline).toBe(true);
    expect(drain.stoppedOn).toBe("offline");
    expect(harness.sent).toHaveLength(0);
    expect(await harness.outbox.pending()).toHaveLength(1);

    harness.connectivity.setOnline(true);
    const replay = await harness.outbox.drain();
    expect(replay.acked).toBe(1);
    expect(harness.sent).toHaveLength(1);
    expect(await harness.outbox.pending()).toHaveLength(0);
  });

  it("replays in FIFO order", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("first"));
    await harness.outbox.enqueue(prompt("second"));
    await harness.outbox.enqueue(prompt("third"));

    const result = await harness.outbox.drain();
    expect(result.acked).toBe(3);
    expect(harness.sent.map((request) => request.body)).toEqual([
      { text: "first" },
      { text: "second" },
      { text: "third" },
    ]);
    expect(await harness.outbox.pending()).toEqual([]);
  });

  it("resumes items persisted in the sending state after a restart", async () => {
    const harness = createHarness();
    const { item } = await harness.outbox.enqueue(prompt("crash recovery"));
    expect(item).toBeDefined();
    await harness.storage.put({ ...item!, state: "sending", attempts: 1 });

    const result = await harness.outbox.drain();
    expect(result.acked).toBe(1);
    expect(harness.sent).toHaveLength(1);
    // The same idempotency key travels on the resumed attempt.
    expect(harness.sent[0].idempotencyKey).toBe(item!.idempotencyKey);
  });

  it("shares one in-flight drain between concurrent callers", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("once"));
    const [first, second] = await Promise.all([harness.outbox.drain(), harness.outbox.drain()]);
    expect(second).toBe(first);
    expect(harness.sent).toHaveLength(1);
  });

  it("is a no-op with nothing queued", async () => {
    const harness = createHarness();
    const result = await harness.outbox.drain();
    expect(result.attempted).toBe(0);
    expect(result.stoppedOn).toBe("none");
  });
});

describe("duplicate suppression", () => {
  it("reusing an idempotency key returns the existing item and never sends twice", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({ ...prompt("original"), idempotencyKey: "fixed-key" });
    await harness.outbox.drain();
    expect(harness.sent).toHaveLength(1);

    const duplicate = await harness.outbox.enqueue({
      ...prompt("different body, same key"),
      idempotencyKey: "fixed-key",
    });
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.reason).toBe("idempotency-key");
    await harness.outbox.drain();
    expect(harness.sent).toHaveLength(1);
  });

  it("suppresses identical content while a copy is pending", async () => {
    const harness = createHarness();
    const first = await harness.outbox.enqueue(prompt("same"));
    const second = await harness.outbox.enqueue(prompt("same"));

    expect(second.status).toBe("duplicate");
    expect(second.reason).toBe("request-hash");
    expect(second.item?.id).toBe(first.item?.id);
    expect(await harness.outbox.pending()).toHaveLength(1);

    await harness.outbox.drain();
    expect(harness.sent).toHaveLength(1);
  });

  it("suppresses identical content while a copy is in conflict", async () => {
    const harness = createHarness();
    harness.respond({ status: 409, body: { version: 2 } });
    await harness.outbox.enqueue(prompt("conflicting"));
    await harness.outbox.drain();

    const duplicate = await harness.outbox.enqueue(prompt("conflicting"));
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.reason).toBe("request-hash");
  });

  it("treats the same content as a new intent once the first copy is acknowledged", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("again"));
    await harness.outbox.drain();
    const second = await harness.outbox.enqueue(prompt("again"));
    expect(second.status).toBe("queued");
    await harness.outbox.drain();
    expect(harness.sent).toHaveLength(2);
  });

  it("sends only once when storage holds two copies of one key", async () => {
    const harness = createHarness();
    const { item } = await harness.outbox.enqueue({ ...prompt("dup"), idempotencyKey: "same-key" });
    await harness.storage.put({ ...item!, id: `${item!.id}-copy`, seq: item!.seq + 1 });

    const result = await harness.outbox.drain();
    expect(harness.sent).toHaveLength(1);
    expect(result.deduped).toBe(1);
  });
});

describe("TTL expiry", () => {
  it("drops expired items instead of sending them", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({ ...prompt("stale"), ttlMs: 100 });
    harness.advance(100);

    const result = await harness.outbox.drain();
    expect(result.expired).toBe(1);
    expect(harness.sent).toHaveLength(0);
    expect(await harness.outbox.list()).toHaveLength(0);
  });

  it("expires stale items even when fresher ones are replayed", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue({ ...prompt("fresh"), ttlMs: 10_000 });
    await harness.outbox.enqueue({ ...prompt("stale"), ttlMs: 100 });
    harness.advance(200);

    const result = await harness.outbox.drain();
    expect(result.acked).toBe(1);
    expect(result.expired).toBe(1);
    expect(harness.sent.map((request) => request.body)).toEqual([{ text: "fresh" }]);
  });

  it("prunes expired items and stale acknowledged ledger entries", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("acked"));
    await harness.outbox.drain();
    await harness.outbox.enqueue({ ...prompt("expires"), ttlMs: 10 });

    harness.advance(10);
    expect(await harness.outbox.prune()).toEqual({ expired: 1, acked: 0 });
    harness.advance(24 * 60 * 60 * 1_000);
    expect(await harness.outbox.prune()).toEqual({ expired: 0, acked: 1 });
    expect(await harness.outbox.list()).toEqual([]);
  });

  it("refuses a non-positive TTL", async () => {
    const harness = createHarness();
    expect((await harness.outbox.enqueue({ ...prompt("now"), ttlMs: 0 })).status).toBe("expired");
    expect(await harness.outbox.list()).toEqual([]);
  });
});

describe("exponential backoff", () => {
  it("doubles the delay per attempt, caps it, and skips until due", async () => {
    const harness = createHarness({ backoff: { baseMs: 100, maxMs: 400 } });
    const { item } = await harness.outbox.enqueue(prompt("flaky"));

    harness.respond({ status: 500 });
    let result = await harness.outbox.drain();
    expect(result.retried).toBe(1);
    expect((await harness.outbox.list())[0].attempts).toBe(1);
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 100);

    result = await harness.outbox.drain();
    expect(result.skipped).toBe(1);
    expect(result.stoppedOn).toBe("backoff");
    expect(harness.sent).toHaveLength(1);

    harness.advance(100);
    harness.respond({ status: 500 });
    await harness.outbox.drain();
    expect((await harness.outbox.list())[0].attempts).toBe(2);
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 200);

    harness.advance(200);
    harness.respond({ status: 500 });
    await harness.outbox.drain();
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 400);

    harness.advance(400);
    harness.respond({ status: 500 });
    await harness.outbox.drain();
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 400);
    expect((await harness.outbox.list())[0].id).toBe(item!.id);
  });

  it("honours Retry-After within the cap", async () => {
    const harness = createHarness({ backoff: { baseMs: 100, maxMs: 400 } });
    await harness.outbox.enqueue(prompt("limited"));

    harness.respond({ status: 429, retryAfterMs: 250 });
    await harness.outbox.drain();
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 250);

    harness.advance(250);
    harness.respond({ status: 429, retryAfterMs: 999_999 });
    await harness.outbox.drain();
    expect((await harness.outbox.list())[0].nextAttemptAt).toBe(harness.now() + 400);
  });

  it("stops the drain on a transient failure to preserve order", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("one"));
    await harness.outbox.enqueue(prompt("two"));
    await harness.outbox.enqueue(prompt("three"));
    harness.respond(new Error("network unreachable"), { status: 200 }, { status: 200 });

    const first = await harness.outbox.drain();
    expect(first.retried).toBe(1);
    expect(first.stoppedOn).toBe("retry");
    expect(harness.sent).toHaveLength(1);

    harness.advance(1_000);
    const second = await harness.outbox.drain();
    expect(second.acked).toBe(3);
    // "one" is retried first (same FIFO position), then the untouched tail.
    expect(harness.sent.map((request) => request.body)).toEqual([
      { text: "one" },
      { text: "one" },
      { text: "two" },
      { text: "three" },
    ]);
  });

  it("restarts at the base delay after a success", async () => {
    const harness = createHarness({ backoff: { baseMs: 100 } });
    await harness.outbox.enqueue(prompt("first"));
    harness.respond({ status: 500 });
    await harness.outbox.drain();
    harness.advance(100);
    await harness.outbox.drain();

    await harness.outbox.enqueue(prompt("second"));
    harness.respond({ status: 500 });
    await harness.outbox.drain();
    const second = (await harness.outbox.list()).find((item) => item.body && (item.body as { text: string }).text === "second");
    expect(second?.attempts).toBe(1);
    expect(second?.nextAttemptAt).toBe(harness.now() + 100);
  });
});

describe("permanent failures", () => {
  it("surfaces 4xx failures and keeps draining", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("bad"));
    await harness.outbox.enqueue(prompt("good"));
    harness.respond({ status: 400, body: { message: "invalid prompt" } }, { status: 200 });

    const result = await harness.outbox.drain();
    expect(result.failed).toBe(1);
    expect(result.acked).toBe(1);
    const failed = await harness.outbox.failed();
    expect(failed).toHaveLength(1);
    expect(failed[0].lastError).toBe("invalid prompt");
    expect(failed[0].lastStatus).toBe(400);
  });

  it("stops retrying after the attempt budget", async () => {
    const harness = createHarness({ maxAttempts: 2 });
    const { item } = await harness.outbox.enqueue(prompt("doomed"));
    harness.respond({ status: 500 }, { status: 500 }, { status: 200 });

    await harness.outbox.drain();
    harness.advance(1_000);
    await harness.outbox.drain();
    harness.advance(2_000);
    const result = await harness.outbox.drain();

    expect(harness.sent).toHaveLength(2);
    expect(result.failed).toBe(1);
    const stored = (await harness.outbox.list()).find((entry) => entry.id === item!.id);
    expect(stored?.state).toBe("failed");
    expect(stored?.lastError).toMatch(/retry budget/i);
  });

  it("requeues a failed item on manual retry with a fresh key", async () => {
    const harness = createHarness();
    const { item } = await harness.outbox.enqueue(prompt("retry me"));
    harness.respond({ status: 422, body: { message: "nope" } });
    await harness.outbox.drain();
    const failed = (await harness.outbox.failed())[0];

    expect(await harness.outbox.retry(failed.id)).toBe(true);
    const requeued = (await harness.outbox.list())[0];
    expect(requeued.state).toBe("queued");
    expect(requeued.idempotencyKey).not.toBe(failed.idempotencyKey);
    expect(requeued.id).toBe(item!.id);

    await harness.outbox.drain();
    expect(await harness.outbox.failed()).toEqual([]);
    expect((await harness.outbox.list())[0].state).toBe("acked");
  });

  it("discards items in any state", async () => {
    const harness = createHarness();
    const { item } = await harness.outbox.enqueue(prompt("drop me"));
    expect(await harness.outbox.discard(item!.id)).toBe(true);
    expect(await harness.outbox.list()).toEqual([]);
    expect(await harness.outbox.discard("missing")).toBe(false);
  });
});

describe("events and stats", () => {
  it("emits enqueue, ack and dedupe events", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("eventful"));
    await harness.outbox.enqueue(prompt("eventful"));
    await harness.outbox.drain();

    const types = harness.events.map((event) => event.type);
    expect(types).toContain("enqueued");
    expect(types).toContain("deduped");
    expect(types).toContain("acked");
  });

  it("counts items by state", async () => {
    const harness = createHarness();
    await harness.outbox.enqueue(prompt("a"));
    await harness.outbox.enqueue(prompt("b"));
    harness.respond({ status: 409, body: {} }, { status: 200 });
    await harness.outbox.drain();

    expect(await harness.outbox.stats()).toEqual({
      queued: 0,
      sending: 0,
      conflict: 1,
      failed: 0,
      acked: 1,
      total: 2,
    });
  });
});

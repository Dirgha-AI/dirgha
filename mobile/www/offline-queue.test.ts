// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryQueueStorage,
  OfflineOutboundQueue,
  OUTBOUND_QUEUE_SCHEMA_VERSION,
  OUTBOUND_QUEUE_STORAGE_KEY,
  renderOutboundQueue,
  type OutboundConnectivity,
  type OutboundMessage,
  type OutboundQueueScheduler,
  type OutboundQueueStorage,
  type OutboundTransport,
} from "./offline-queue";

function memoryStorage(): OutboundQueueStorage & { dump(): Record<string, string> } {
  const storage = createMemoryQueueStorage();
  return {
    ...storage,
    dump() {
      const out: Record<string, string> = {};
      return out;
    },
  };
}

interface ManualConnectivity extends OutboundConnectivity {
  setOnline(online: boolean): void;
  listenerCount(): number;
}

function manualConnectivity(initial: boolean): ManualConnectivity {
  let online = initial;
  const listeners = new Set<(online: boolean) => void>();
  return {
    isOnline: () => online,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setOnline(next) {
      if (online === next) return;
      online = next;
      for (const listener of [...listeners]) listener(online);
    },
    listenerCount: () => listeners.size,
  };
}

interface ScheduledTimer {
  handler: () => void;
  ms: number;
  cleared: boolean;
}

function manualScheduler(): OutboundQueueScheduler & {
  timers: ScheduledTimer[];
  clear(): void;
} {
  const timers: ScheduledTimer[] = [];
  return {
    timers,
    setTimeout(handler, ms) {
      const timer: ScheduledTimer = { handler, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(handle) {
      (handle as ScheduledTimer).cleared = true;
    },
    clear() {
      timers.length = 0;
    },
  };
}

function fakeNow(start = 1_000_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms: number) {
      value += ms;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

afterEach(() => {
  localStorage.clear();
});

describe("OfflineOutboundQueue persistence", () => {
  it("persists with the versioned schema in localStorage and restores after reload", () => {
    const clock = fakeNow();
    const first = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 202 })) },
      now: clock.now,
      createId: () => "client-id-1",
    });
    const result = first.enqueue({ sessionId: "sess_1", body: "hello while offline" });
    expect(result).toMatchObject({ status: "queued", item: { id: "client-id-1" } });

    const raw = localStorage.getItem(OUTBOUND_QUEUE_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw as string);
    expect(persisted.version).toBe(OUTBOUND_QUEUE_SCHEMA_VERSION);
    expect(persisted.version).toBe(1);
    expect(persisted.sentIds).toEqual([]);
    expect(persisted.items).toHaveLength(1);
    expect(persisted.items[0]).toMatchObject({
      id: "client-id-1",
      sessionId: "sess_1",
      body: "hello while offline",
      state: "pending",
    });

    const second = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 202 })) },
      now: clock.now,
    });
    expect(second.getViewState().pending).toHaveLength(1);
    expect(second.getViewState().pending[0].body).toBe("hello while offline");
    first.dispose();
    second.dispose();
  });

  it("fails closed on an unsupported schema version or corrupt storage", () => {
    const storage = createMemoryQueueStorage();
    storage.setItem(
      OUTBOUND_QUEUE_STORAGE_KEY,
      JSON.stringify({ version: 2, items: [], sentIds: [] }),
    );
    const transport: OutboundTransport = { send: vi.fn(async () => ({ status: 200 })) };
    const queue = new OfflineOutboundQueue({ transport, storage });
    expect(queue.getViewState().error).toMatch(/version/i);
    expect(queue.enqueue({ sessionId: "s", body: "x" })).toMatchObject({
      status: "rejected",
      code: "queue-read-only",
    });
    expect(queue.getViewState().pending).toEqual([]);

    const corrupt = createMemoryQueueStorage();
    corrupt.setItem(OUTBOUND_QUEUE_STORAGE_KEY, "{not json");
    const corruptQueue = new OfflineOutboundQueue({ transport, storage: corrupt });
    expect(corruptQueue.getViewState().error).toMatch(/corrupted/i);
    expect(corruptQueue.getViewState().pending).toEqual([]);
    queue.dispose();
    corruptQueue.dispose();
  });

  it("does not resend a message recovered from the sending state after a restart", async () => {
    const clock = fakeNow();
    const storage = createMemoryQueueStorage();
    const first = new OfflineOutboundQueue({
      transport: {
        send: async (message) => {
          expect(message.state).toBe("sending");
          throw new Error("network dropped mid-send");
        },
      },
      storage,
      now: clock.now,
      createId: () => "mid-send",
      retryBaseMs: 100,
    });
    first.enqueue({ sessionId: "s", body: "might have been sent" });
    // Make the persisted record look like a crash happened during send.
    const raw = JSON.parse(storage.getItem(OUTBOUND_QUEUE_STORAGE_KEY) as string);
    raw.items[0].state = "sending";
    raw.items[0].attempts = 1;
    storage.setItem(OUTBOUND_QUEUE_STORAGE_KEY, JSON.stringify(raw));

    const send = vi.fn(async () => ({ status: 202 }));
    const second = new OfflineOutboundQueue({ transport: { send }, storage, now: clock.now });
    const failed = second.getViewState().failed;
    expect(failed).toHaveLength(1);
    expect(failed[0].lastError).toMatch(/unknown/i);
    const drain = await second.drain();
    expect(send).not.toHaveBeenCalled();
    expect(drain.attempted).toBe(0);

    // A deliberate manual retry is allowed and sends once.
    expect(second.retry("mid-send")).toMatchObject({ status: "queued" });
    await second.drain();
    expect(send).toHaveBeenCalledTimes(1);
    first.dispose();
    second.dispose();
  });

  it("drops duplicate stored ids and ids already in the sent ledger", () => {
    const storage = createMemoryQueueStorage();
    const baseItem: OutboundMessage = {
      id: "one",
      sessionId: "s",
      body: "hello",
      createdAt: 1,
      updatedAt: 1,
      attempts: 0,
      nextAttemptAt: 1,
      state: "pending",
    };
    storage.setItem(
      OUTBOUND_QUEUE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        items: [baseItem, { ...baseItem, body: "duplicate" }, { ...baseItem, id: "sent" }],
        sentIds: ["sent"],
      }),
    );
    const queue = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 200 })) },
      storage,
    });
    const state = queue.getViewState();
    expect(state.pending).toHaveLength(1);
    expect(state.pending[0].body).toBe("hello");
    queue.dispose();
  });

  it("blocks enqueue when storage throws and leaves state unchanged", () => {
    const failing: OutboundQueueStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    const queue = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 200 })) },
      storage: failing,
    });
    expect(queue.enqueue({ sessionId: "s", body: "x" })).toMatchObject({
      status: "rejected",
      code: "storage-unavailable",
    });
    expect(queue.getViewState().pending).toHaveLength(0);
    expect(queue.getViewState().error).toBeTruthy();
    queue.dispose();
  });

  it("enforces the queue size cap and rejects oversized messages", () => {
    const storage = memoryStorage();
    const queue = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 200 })) },
      storage,
      maxBytes: 700,
      maxMessageBytes: 500,
      now: () => 1000,
      createId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });
    expect(queue.enqueue({ sessionId: "s", body: "x".repeat(501) })).toMatchObject({
      status: "rejected",
      code: "message-too-large",
    });
    expect(queue.enqueue({ sessionId: "s", body: "a".repeat(450) })).toMatchObject({
      status: "queued",
    });
    const before = storage.getItem(OUTBOUND_QUEUE_STORAGE_KEY);
    expect(queue.enqueue({ sessionId: "s", body: "b".repeat(450) })).toMatchObject({
      status: "rejected",
      code: "queue-full",
    });
    expect(storage.getItem(OUTBOUND_QUEUE_STORAGE_KEY)).toBe(before);
    expect(queue.getViewState().pending).toHaveLength(1);
    queue.dispose();
  });

  it("refuses to load a stored queue larger than its size cap", () => {
    const storage = createMemoryQueueStorage();
    storage.setItem(
      OUTBOUND_QUEUE_STORAGE_KEY,
      JSON.stringify({ version: 1, items: [], sentIds: [], padding: "x".repeat(1000) }),
    );
    const queue = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 200 })) },
      storage,
      maxBytes: 600,
    });
    expect(queue.getViewState().error).toMatch(/size limit/i);
    expect(queue.getViewState().pending).toEqual([]);
    queue.dispose();
  });
});

describe("OfflineOutboundQueue delivery", () => {
  it("queues offline, sends once on reconnect, and never twice for the same id", async () => {
    const clock = fakeNow();
    const connectivity = manualConnectivity(false);
    const send = vi.fn(async () => ({ status: 202 }));
    const storage = createMemoryQueueStorage();
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage,
      connectivity,
      now: clock.now,
      createId: () => "same-id",
    });
    expect(queue.enqueue({ sessionId: "sess", body: "offline note" })).toMatchObject({
      status: "queued",
    });
    expect(queue.enqueue({ sessionId: "sess", body: "duplicate note", id: "same-id" })).toMatchObject({
      status: "duplicate",
    });
    const offlineDrain = await queue.drain();
    expect(offlineDrain.offline).toBe(true);
    expect(offlineDrain.attempted).toBe(0);
    expect(send).not.toHaveBeenCalled();

    queue.start();
    expect(queue.getViewState().pending).toHaveLength(1);
    connectivity.setOnline(true);
    await flushMicrotasks();
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue.getViewState().pending).toHaveLength(0);

    const persisted = JSON.parse(storage.getItem(OUTBOUND_QUEUE_STORAGE_KEY) as string);
    expect(persisted.items).toEqual([]);
    expect(persisted.sentIds).toContain("same-id");

    // The same client id is rejected even after the item was acked.
    expect(queue.enqueue({ sessionId: "sess", body: "again", id: "same-id" })).toMatchObject({
      status: "duplicate",
    });
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(1);
    queue.dispose();
  });

  it("shares one in-flight drain and dedupes ids added while sending", async () => {
    let resolveSend: ((value: { status: number }) => void) | undefined;
    const send = vi.fn(
      () =>
        new Promise<{ status: number }>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage: createMemoryQueueStorage(),
      now: () => 5000,
      createId: () => "in-flight",
    });
    queue.enqueue({ sessionId: "s", body: "first" });
    const firstDrain = queue.drain();
    const secondDrain = queue.drain();
    expect(secondDrain).toBe(firstDrain);
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(1);
    expect(queue.enqueue({ sessionId: "s", body: "first", id: "in-flight" })).toMatchObject({
      status: "duplicate",
    });
    expect(queue.cancel("in-flight")).toMatchObject({ status: "rejected", code: "in-flight" });
    expect(queue.edit("in-flight", "changed")).toMatchObject({
      status: "rejected",
      code: "in-flight",
    });
    resolveSend?.({ status: 201 });
    const result = await firstDrain;
    expect(result.sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    queue.dispose();
  });

  it("retries with bounded exponential backoff and stops at max attempts", async () => {
    const clock = fakeNow(10_000);
    const send = vi.fn(async () => {
      throw new Error("network down");
    });
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage: createMemoryQueueStorage(),
      now: clock.now,
      retryBaseMs: 1_000,
      retryFactor: 2,
      retryMaxMs: 2_500,
      maxAttempts: 4,
      createId: () => "retry-id",
    });
    queue.enqueue({ sessionId: "s", body: "retry me" });

    let result = await queue.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.retried).toBe(1);
    let pending = queue.getViewState().pending[0];
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt).toBe(11_000);
    expect(pending.lastError).toBe("Network error.");

    // Not due yet: skipped without calling the transport.
    result = await queue.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBe(1);

    clock.advance(1_000);
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(2);
    pending = queue.getViewState().pending[0];
    expect(pending.attempts).toBe(2);
    expect(pending.nextAttemptAt).toBe(13_000); // +2000

    clock.advance(2_000);
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(3);
    pending = queue.getViewState().pending[0];
    expect(pending.attempts).toBe(3);
    expect(pending.nextAttemptAt).toBe(15_500); // +2500 capped

    clock.advance(2_500);
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(4);
    const failed = queue.getViewState().failed;
    expect(failed).toHaveLength(1);
    expect(failed[0].lastError).toBe("Network error.");
    expect(queue.getViewState().pending).toEqual([]);

    // Failed items are not retried automatically.
    clock.advance(60_000);
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(4);
    queue.dispose();
  });

  it("schedules bounded retry timers while started and stops on offline", async () => {
    const clock = fakeNow(0);
    const connectivity = manualConnectivity(false);
    const scheduler = manualScheduler();
    const send = vi.fn(async () => {
      throw new Error("still offline-ish");
    });
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage: createMemoryQueueStorage(),
      connectivity,
      scheduler,
      now: clock.now,
      retryBaseMs: 1_000,
      retryFactor: 2,
      retryMaxMs: 1_500,
      maxAttempts: 5,
      createId: () => "timer-id",
    });
    queue.enqueue({ sessionId: "s", body: "later" });
    const stop = queue.start();
    expect(scheduler.timers).toHaveLength(0);
    expect(connectivity.listenerCount()).toBe(1);

    connectivity.setOnline(true);
    const first = await queue.drain();
    expect(first.retried).toBe(1);
    expect(scheduler.timers).toHaveLength(1);
    expect(scheduler.timers[0].cleared).toBe(false);
    expect(scheduler.timers[0].ms).toBe(1_000);

    clock.advance(1_000);
    scheduler.timers[0].handler();
    const second = await queue.drain();
    expect(second.retried).toBe(1);
    expect(scheduler.timers).toHaveLength(2);
    // 2000ms exponential delay is capped at retryMaxMs.
    expect(scheduler.timers[1].ms).toBe(1_500);

    stop();
    expect(connectivity.listenerCount()).toBe(0);
    expect(scheduler.timers[1].cleared).toBe(true);
    queue.dispose();
  });

  it("marks permanent HTTP failures as failed and supports manual retry", async () => {
    const send = vi
      .fn<OutboundTransport["send"]>()
      .mockResolvedValueOnce({ status: 400 })
      .mockResolvedValueOnce({ status: 200 });
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage: createMemoryQueueStorage(),
      createId: () => "perm",
    });
    queue.enqueue({ sessionId: "s", body: "bad request" });
    const result = await queue.drain();
    expect(result.failed).toBe(1);
    expect(queue.getViewState().failed[0]).toMatchObject({
      id: "perm",
      lastError: "HTTP 400",
      lastStatus: 400,
    });
    expect(queue.retry("perm")).toMatchObject({ status: "queued" });
    await queue.drain();
    expect(send).toHaveBeenCalledTimes(2);
    expect(queue.getViewState().failed).toEqual([]);
    queue.dispose();
  });

  it("allows editing and cancelling pending or failed messages", async () => {
    const clock = fakeNow();
    const storage = createMemoryQueueStorage();
    const send = vi.fn(async () => ({ status: 200 }));
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage,
      now: clock.now,
    });
    const one = queue.enqueue({ sessionId: "s", body: "first draft", id: "one" });
    const two = queue.enqueue({ sessionId: "s", body: "to cancel", id: "two" });
    expect(one.status).toBe("queued");
    expect(two.status).toBe("queued");

    expect(queue.edit("one", "edited body")).toMatchObject({
      status: "edited",
      item: { id: "one", body: "edited body" },
    });
    expect(queue.edit("one", "   ")).toMatchObject({
      status: "rejected",
      code: "invalid-message",
    });
    expect(queue.edit("missing", "x")).toMatchObject({ status: "rejected", code: "not-found" });
    expect(queue.cancel("two")).toEqual({ status: "cancelled", id: "two" });
    expect(queue.cancel("two")).toMatchObject({ status: "rejected", code: "not-found" });
    expect(queue.getViewState().pending.map((item) => item.body)).toEqual(["edited body"]);

    // Persisted edit survives reload.
    const reloaded = new OfflineOutboundQueue({
      transport: { send },
      storage,
      now: clock.now,
    });
    expect(reloaded.getViewState().pending[0].body).toBe("edited body");
    queue.dispose();
    reloaded.dispose();
  });

  it("editing a failed message resets attempts and requeues it", async () => {
    const clock = fakeNow();
    const send = vi
      .fn<OutboundTransport["send"]>()
      .mockResolvedValueOnce({ status: 500 })
      .mockResolvedValueOnce({ status: 200 });
    const queue = new OfflineOutboundQueue({
      transport: { send },
      storage: createMemoryQueueStorage(),
      now: clock.now,
      maxAttempts: 1,
      createId: () => "failed-then-edited",
    });
    queue.enqueue({ sessionId: "s", body: "broken" });
    await queue.drain();
    expect(queue.getViewState().failed).toHaveLength(1);
    const edited = queue.edit("failed-then-edited", "fixed");
    expect(edited).toMatchObject({
      status: "edited",
      item: { state: "pending", attempts: 0, body: "fixed" },
    });
    await queue.drain();
    expect(queue.getViewState().failed).toEqual([]);
    expect(queue.getViewState().pending).toEqual([]);
    queue.dispose();
  });
});

describe("OfflineOutboundQueue UI", () => {
  it("exposes pending and failed state and notifies subscribers", async () => {
    const queue = new OfflineOutboundQueue({
      transport: { send: vi.fn(async () => ({ status: 400 })) },
      storage: createMemoryQueueStorage(),
      createId: (() => {
        let n = 0;
        return () => `id-${++n}`;
      })(),
    });
    const states: string[][] = [];
    const unsubscribe = queue.subscribe((state) => {
      states.push([
        ...state.pending.map((item) => item.id),
        ...state.failed.map((item) => item.id),
      ]);
    });
    queue.enqueue({ sessionId: "s", body: "one" });
    queue.enqueue({ sessionId: "s", body: "two" });
    await queue.drain();
    const view = queue.getViewState();
    expect(view.failed).toHaveLength(2);
    expect(view.pending).toHaveLength(0);
    expect(view.online).toBe(true);
    expect(states.length).toBeGreaterThanOrEqual(3);
    unsubscribe();
    queue.dispose();
  });

  it("renders accessible pending and failed items with working actions", () => {
    const container = document.createElement("div");
    const onEdit = vi.fn();
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const pending: OutboundMessage = {
      id: "p1",
      sessionId: "s",
      body: "pending <b>message</b>",
      createdAt: 1,
      updatedAt: 1,
      attempts: 1,
      nextAttemptAt: 5,
      state: "pending",
      lastError: "HTTP 503",
    };
    const failed: OutboundMessage = {
      id: "f1",
      sessionId: "s",
      body: "failed message",
      createdAt: 2,
      updatedAt: 2,
      attempts: 2,
      nextAttemptAt: 2,
      state: "failed",
      lastError: "HTTP 400",
    };
    renderOutboundQueue(
      container,
      { pending: [pending], sending: [], failed: [failed], online: false },
      { onEdit, onCancel, onRetry },
    );

    expect(container.querySelector("section")?.getAttribute("aria-label")).toBe(
      "Outgoing messages",
    );
    const status = container.querySelector('[role="status"]');
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.textContent).toContain("1 waiting");
    expect(status?.textContent).toContain("1 failed");
    expect(status?.textContent).toContain("offline");
    // Body is rendered as text, not markup.
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("pending <b>message</b>");
    expect(container.textContent).toContain("Failed: HTTP 400");

    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.length).toBe(5);
    for (const button of buttons) {
      expect(button.type).toBe("button");
      expect(button.getAttribute("aria-label")).toBeTruthy();
    }
    const retry = buttons.find((button) => button.textContent === "Retry");
    retry?.click();
    expect(onRetry).toHaveBeenCalledWith("f1");
    const edits = buttons.filter((button) => button.textContent === "Edit");
    edits[0]?.click();
    expect(onEdit).toHaveBeenCalledWith("p1", "pending <b>message</b>");
    const cancels = buttons.filter((button) => button.textContent === "Cancel");
    cancels[1]?.click();
    expect(onCancel).toHaveBeenCalledWith("f1");
  });

  it("shows an honest empty state and storage errors", () => {
    const container = document.createElement("div");
    renderOutboundQueue(container, {
      pending: [],
      sending: [],
      failed: [],
      online: true,
      error: "Saved queue is corrupted and was not loaded.",
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("corrupted");
    expect(container.textContent).toContain("No messages are waiting to send.");
  });
});

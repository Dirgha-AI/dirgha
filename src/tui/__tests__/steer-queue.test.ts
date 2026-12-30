import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DurableSteerQueue,
  STEER_QUEUE_SCHEMA,
  SteerQueueError,
  SteerQueueFullError,
} from "../steer-queue.js";

async function queueFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-steer-queue-"));
  return join(dir, "steer-queue.json");
}

function clock(): () => string {
  let tick = 0;
  return () => `2026-12-30T00:00:0${tick++}.000Z`;
}

describe("durable steer queue", () => {
  it("persists queued steers in sequence order across restarts", async () => {
    const filePath = await queueFile();
    const first = new DurableSteerQueue({ filePath, runId: "run_1", now: clock() });
    const a = first.enqueue("focus on the parser");
    const b = first.enqueue("add a regression test", { mode: "steer" });
    const c = first.enqueue("summarise after", { mode: "queue" });
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);

    const reopened = new DurableSteerQueue({ filePath, runId: "run_1" });
    expect(reopened.pending().map((item) => item.text)).toEqual([
      "focus on the parser",
      "add a regression test",
      "summarise after",
    ]);
    expect(reopened.snapshot().schema).toBe(STEER_QUEUE_SCHEMA);
  });

  it("claims steer items once, before delivery, and keeps queue items", async () => {
    const filePath = await queueFile();
    const queue = new DurableSteerQueue({ filePath, runId: "run_2", now: clock() });
    queue.enqueue("steer one");
    queue.enqueue("after turn", { mode: "queue" });
    queue.enqueue("steer two");

    const claimed = queue.claimSteers();
    expect(claimed.map((item) => item.text)).toEqual(["steer one", "steer two"]);
    expect(claimed.every((item) => item.status === "delivered" && item.deliveredAt)).toBe(true);

    // A restarted process sees the delivery and never re-sends it.
    const reopened = new DurableSteerQueue({ filePath, runId: "run_2" });
    expect(reopened.claimSteers()).toEqual([]);
    expect(reopened.pending().map((item) => item.text)).toEqual(["after turn"]);
    expect(reopened.list({ status: "delivered" })).toHaveLength(2);
  });

  it("bounds the queue and refuses instead of dropping older items", async () => {
    const filePath = await queueFile();
    const queue = new DurableSteerQueue({ filePath, runId: "run_3", maxItems: 2 });
    queue.enqueue("one");
    queue.enqueue("two");
    expect(() => queue.enqueue("three")).toThrow(SteerQueueFullError);
    expect(queue.pending().map((item) => item.text)).toEqual(["one", "two"]);
    queue.claimSteers();
    expect(() => queue.enqueue("three")).not.toThrow();
  });

  it("deduplicates repeated enqueue by idempotency key", async () => {
    const filePath = await queueFile();
    const queue = new DurableSteerQueue({ filePath, runId: "run_4", now: clock() });
    const first = queue.enqueue("same steer", { idempotencyKey: "evt-1" });
    const second = queue.enqueue("same steer", { idempotencyKey: "evt-1" });
    expect(second.id).toBe(first.id);
    expect(queue.list()).toHaveLength(1);
  });

  it("rejects blank text and cancels only queued items", async () => {
    const filePath = await queueFile();
    const queue = new DurableSteerQueue({ filePath, runId: "run_5", now: clock() });
    expect(() => queue.enqueue("   ")).toThrow(SteerQueueError);
    const item = queue.enqueue("cancel me");
    const cancelled = queue.cancel(item.id);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelledAt).toBeDefined();
    expect(() => queue.cancel(item.id)).toThrow(SteerQueueError);
    expect(() => queue.cancel("missing")).toThrow(SteerQueueError);

    const other = queue.enqueue("delivered next");
    queue.claimSteers();
    expect(() => queue.cancel(other.id)).toThrow(SteerQueueError);
  });

  it("fails closed on corrupt files and run-id mismatches", async () => {
    const filePath = await queueFile();
    await writeFile(filePath, "{not json", "utf8");
    expect(() => new DurableSteerQueue({ filePath, runId: "run_6" })).toThrow(SteerQueueError);

    const goodPath = await queueFile();
    new DurableSteerQueue({ filePath: goodPath, runId: "run_a" }).enqueue("hello");
    expect(() => new DurableSteerQueue({ filePath: goodPath, runId: "run_b" })).toThrow(
      SteerQueueError,
    );
  });
});

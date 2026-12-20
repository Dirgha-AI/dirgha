import { describe, expect, it } from "vitest";

import {
  QUEUE_LIMIT,
  editMessage,
  enqueueMessage,
  headMessage,
  isQueueFull,
  moveMessage,
  removeMessage,
  runtimeAdvertisesSteer,
  sanitizeQueue,
  setStatus,
  steerAvailability,
  type QueuedMessage,
} from "./queueModel";

function queueOf(...texts: string[]): QueuedMessage[] {
  return texts.reduce<QueuedMessage[]>(
    (queue, text, index) =>
      enqueueMessage(queue, {
        text,
        messageId: `desktop-${index}`,
        createdAt: "2026-12-20T00:00:00Z",
      }),
    [],
  );
}

describe("queue model", () => {
  it("appends queued messages in submission order and ignores blank text", () => {
    const queue = queueOf("first", "second");
    expect(queue.map((item) => item.text)).toEqual(["first", "second"]);
    expect(queue.map((item) => item.status)).toEqual(["queued", "queued"]);
    expect(enqueueMessage(queue, { text: "   " })).toHaveLength(2);
  });

  it("refuses to grow past the limit instead of dropping older messages", () => {
    const full = queueOf(
      ...Array.from({ length: QUEUE_LIMIT }, (_, index) => `message ${index}`),
    );
    expect(isQueueFull(full)).toBe(true);
    expect(enqueueMessage(full, { text: "overflow" })).toHaveLength(QUEUE_LIMIT);
    expect(full.map((item) => item.text)).toContain("message 0");
  });

  it("reorders by one slot, clamped at both ends", () => {
    const queue = queueOf("first", "second", "third");
    const second = queue[1]!;
    const moved = moveMessage(queue, second.id, -1);
    expect(moved.map((item) => item.text)).toEqual(["second", "first", "third"]);
    expect(moveMessage(moved, second.id, -1).map((item) => item.text)).toEqual([
      "second",
      "first",
      "third",
    ]);
    const last = moved[2]!;
    expect(moveMessage(moved, last.id, 1).map((item) => item.text)).toEqual([
      "second",
      "first",
      "third",
    ]);
  });

  it("edits in place and mints a new idempotency key for the new content", () => {
    const queue = queueOf("first", "second");
    const target = queue[1]!;
    const edited = editMessage(queue, target.id, "  revised  ");
    expect(edited[1]?.id).toBe(target.id);
    expect(edited[1]?.text).toBe("revised");
    expect(edited[1]?.messageId).not.toBe(target.messageId);
    expect(edited[1]?.messageId).toMatch(/^desktop-/);
  });

  it("removes a message when it is edited to empty", () => {
    const queue = queueOf("first", "second");
    expect(editMessage(queue, queue[0]!.id, "   ")).toHaveLength(1);
    expect(removeMessage(queue, queue[1]!.id).map((item) => item.text)).toEqual([
      "first",
    ]);
  });

  it("keeps failures in place with their reason, ready for a retry", () => {
    const queue = queueOf("first", "second");
    const failed = setStatus(queue, queue[0]!.id, "failed", "offline");
    expect(failed[0]?.status).toBe("failed");
    expect(failed[0]?.error).toBe("offline");
    expect(headMessage(failed)?.text).toBe("first");
    const retried = setStatus(failed, queue[0]!.id, "queued");
    expect(retried[0]?.status).toBe("queued");
    expect(retried[0]?.error).toBeNull();
  });

  it("explains why steering is disabled, in both unsupported states", () => {
    const unsupported = steerAvailability({ advertised: false, running: true });
    expect(unsupported.supported).toBe(false);
    expect(unsupported.reasonKey).toBe("composer.queue.steerUnsupported");
    expect(unsupported.reason).toMatch(/does not accept mid-Turn input/);

    const idle = steerAvailability({ advertised: true, running: false });
    expect(idle.supported).toBe(false);
    expect(idle.reasonKey).toBe("composer.queue.steerIdle");

    expect(steerAvailability({ advertised: true, running: true })).toEqual({
      supported: true,
      reasonKey: null,
      reason: null,
    });
  });

  it("reads steer support from the handshake, failing closed when absent", () => {
    expect(
      runtimeAdvertisesSteer({
        capabilities: { methods: ["turn/start", "turn/steer"] },
      }),
    ).toBe(true);
    expect(
      runtimeAdvertisesSteer({ capabilities: { methods: ["turn/start"] } }),
    ).toBe(false);
    expect(runtimeAdvertisesSteer({ capabilities: {} })).toBe(false);
    expect(runtimeAdvertisesSteer(null)).toBe(false);
    expect(runtimeAdvertisesSteer(undefined)).toBe(false);
  });

  it("restores stored messages but never restores an in-flight attempt", () => {
    const restored = sanitizeQueue([
      {
        id: "q-1",
        text: "  keep me  ",
        skillIds: ["skill-a", "skill-a", 7],
        messageId: "desktop-1",
        status: "sending",
        error: "stale",
      },
      { id: "q-1", text: "duplicate id" },
      { id: "q-2", text: "   " },
      "not an object",
      null,
    ]);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.text).toBe("keep me");
    expect(restored[0]?.skillIds).toEqual(["skill-a"]);
    expect(restored[0]?.status).toBe("queued");
    expect(restored[0]?.error).toBeNull();
    expect(sanitizeQueue("nope")).toEqual([]);
    expect(sanitizeQueue([{ id: "q-3", text: "failed", status: "failed" }])[0]
      ?.status).toBe("failed");
  });
});

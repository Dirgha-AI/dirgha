import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../../app/i18n";
import type { InteractiveDelivery } from "../../../app/interactiveTurnRouter";
import { __resetQueueStoreForTests, readQueued, writeQueued } from "./queueStore";
import { useComposerQueue, type ComposerQueueOptions } from "./useComposerQueue";

type Send = ComposerQueueOptions["send"];

function props(overrides: Partial<ComposerQueueOptions> = {}): ComposerQueueOptions {
  return {
    threadId: "thread-a",
    runningTurnId: null,
    canExecute: true,
    busy: false,
    steerAdvertised: true,
    send: vi.fn<Send>(async () => "started"),
    ...overrides,
  };
}

function renderQueue(initial: ComposerQueueOptions = props()) {
  const view = renderHook(
    (options: ComposerQueueOptions) => useComposerQueue(options),
    { initialProps: initial },
  );
  return { ...view, set: (next: ComposerQueueOptions) => view.rerender(next) };
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
  localStorage.clear();
  __resetQueueStoreForTests();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("composer queue", () => {
  it("adds optimistically without touching the runtime", () => {
    const send = vi.fn(async () => "started" as InteractiveDelivery);
    const queue = renderQueue(props({ runningTurnId: "turn-1", send }));

    act(() => {
      expect(queue.result.current.enqueue("queued text", ["skill-a"])).toBe(true);
    });

    expect(queue.result.current.items).toHaveLength(1);
    expect(queue.result.current.items[0]?.text).toBe("queued text");
    expect(queue.result.current.items[0]?.skillIds).toEqual(["skill-a"]);
    expect(send).not.toHaveBeenCalled();
    // The list survives a reload: it is written per Session.
    expect(readQueued("thread-a")).toHaveLength(1);
  });

  it("refuses blank input and a full queue without losing the draft", () => {
    const queue = renderQueue(props({ runningTurnId: "turn-1" }));
    act(() => {
      expect(queue.result.current.enqueue("   ")).toBe(false);
    });
    expect(queue.result.current.items).toHaveLength(0);

    act(() => {
      writeQueued(
        "thread-a",
        Array.from({ length: 20 }, (_, index) => ({
          id: `q-${index}`,
          text: `message ${index}`,
          skillIds: [],
          messageId: `desktop-${index}`,
          status: "queued" as const,
          error: null,
          createdAt: "2026-12-20T00:00:00Z",
        })),
      );
    });
    act(() => {
      expect(queue.result.current.enqueue("one more")).toBe(false);
    });
    expect(queue.result.current.notice?.text).toMatch(/holds 20 messages/);
    expect(queue.result.current.items).toHaveLength(20);
  });

  it("runs the head of the queue once the Turn ends, one at a time", async () => {
    const send = vi.fn<Send>(async () => "started");
    const queue = renderQueue(props({ runningTurnId: "turn-1", send }));

    act(() => {
      queue.result.current.enqueue("first");
      queue.result.current.enqueue("second");
    });
    expect(send).not.toHaveBeenCalled();

    // The Turn ended: exactly the head is delivered, with its idempotency key.
    queue.set(props({ runningTurnId: null, send }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      "first",
      [],
      expect.stringMatching(/^desktop-/),
    );
    await waitFor(() => expect(queue.result.current.items).toHaveLength(1));
    expect(queue.result.current.items[0]?.text).toBe("second");

    // The second message waits for the next Turn to finish.
    queue.set(props({ runningTurnId: "turn-2", send }));
    queue.set(props({ runningTurnId: null, send }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith(
      "second",
      [],
      expect.stringMatching(/^desktop-/),
    );
    await waitFor(() => expect(queue.result.current.items).toHaveLength(0));
  });

  it("keeps a message whose delivery failed and stops the drain", async () => {
    const send = vi.fn<Send>(async () => null);
    const queue = renderQueue(props({ runningTurnId: "turn-1" }));

    act(() => {
      queue.result.current.enqueue("please deliver");
    });
    queue.set(props({ runningTurnId: null, send }));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(queue.result.current.items[0]?.status).toBe("failed"),
    );
    expect(queue.result.current.items[0]?.text).toBe("please deliver");
    expect(queue.result.current.items[0]?.error).toMatch(/still queued/);
    expect(queue.result.current.notice?.tone).toBe("error");

    // A retry re-arms the same message; it is delivered once and removed.
    const retrySend = vi.fn<Send>(async () => "started");
    queue.set(props({ runningTurnId: null, send: retrySend }));
    act(() => {
      queue.result.current.retry(queue.result.current.items[0]!.id);
    });
    await waitFor(() => expect(retrySend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(queue.result.current.items).toHaveLength(0));
  });

  it("delivers a queued message into the running Turn when steering is supported", async () => {
    const send = vi.fn<Send>(async () => "steered");
    const queue = renderQueue(props({ runningTurnId: "turn-1", send }));
    act(() => {
      queue.result.current.enqueue("steer me", ["skill-a"]);
    });
    const id = queue.result.current.items[0]!.id;
    act(() => queue.result.current.steer(id));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      "steer me",
      ["skill-a"],
      expect.stringMatching(/^desktop-/),
    );
    await waitFor(() => expect(queue.result.current.items).toHaveLength(0));
    expect(queue.result.current.notice?.text).toBe(
      "Delivered into the running Turn.",
    );
  });

  it("does not attempt steering when the runtime is not steerable", async () => {
    const send = vi.fn<Send>(async () => "steered");
    const queue = renderQueue(
      props({ runningTurnId: "turn-1", steerAdvertised: false, send }),
    );
    act(() => {
      queue.result.current.enqueue("keep me");
    });
    const id = queue.result.current.items[0]!.id;

    expect(queue.result.current.availability.supported).toBe(false);
    act(() => queue.result.current.steer(id));

    expect(send).not.toHaveBeenCalled();
    expect(queue.result.current.items).toHaveLength(1);
    expect(queue.result.current.notice?.text).toMatch(/does not accept mid-Turn/);
  });

  it("parks a restored queue until an explicit send or the next Turn ending", async () => {
    writeQueued("thread-a", [
      {
        id: "q-restored",
        text: "restored later",
        skillIds: [],
        messageId: "desktop-restored",
        status: "queued",
        error: null,
        createdAt: "2026-12-20T00:00:00Z",
      },
    ]);
    const send = vi.fn<Send>(async () => "started");
    const queue = renderQueue(props({ runningTurnId: null, send }));

    expect(queue.result.current.items).toHaveLength(1);
    // Reopening the app never sends old text on its own.
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();

    act(() => {
      queue.result.current.sendNow(queue.result.current.items[0]!.id);
    });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      "restored later",
      [],
      "desktop-restored",
    );
    await waitFor(() => expect(queue.result.current.items).toHaveLength(0));
  });

  it("delivers a message queued while the Session is idle as soon as it can send", async () => {
    const send = vi.fn<Send>(async () => "started");
    const queue = renderQueue(props({ runningTurnId: null, busy: true, send }));

    act(() => {
      expect(queue.result.current.enqueue("queued while the last Turn finished")).toBe(true);
    });
    expect(send).not.toHaveBeenCalled();

    queue.set(props({ runningTurnId: null, busy: false, send }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      "queued while the last Turn finished",
      [],
      expect.stringMatching(/^desktop-/),
    );
    await waitFor(() => expect(queue.result.current.items).toHaveLength(0));
  });

  it("does not auto-send a restored message when a newer one is queued", async () => {
    writeQueued("thread-a", [
      {
        id: "q-restored",
        text: "restored later",
        skillIds: [],
        messageId: "desktop-restored",
        status: "queued",
        error: null,
        createdAt: "2026-12-20T00:00:00Z",
      },
    ]);
    const send = vi.fn<Send>(async () => "started");
    const queue = renderQueue(props({ runningTurnId: null, send }));

    act(() => {
      queue.result.current.enqueue("a new message");
    });
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    expect(queue.result.current.items.map((item) => item.text)).toEqual([
      "restored later",
      "a new message",
    ]);
  });

  it("keeps each Session's queue separate", () => {
    const queue = renderQueue(
      props({ threadId: "thread-a", runningTurnId: "turn-1" }),
    );
    act(() => {
      queue.result.current.enqueue("only for a");
    });
    expect(queue.result.current.items).toHaveLength(1);

    queue.set(props({ threadId: "thread-b", runningTurnId: "turn-2" }));
    expect(queue.result.current.items).toHaveLength(0);

    queue.set(props({ threadId: "thread-a", runningTurnId: "turn-1" }));
    expect(queue.result.current.items[0]?.text).toBe("only for a");
  });

  it("edits, reorders and cancels without sending anything", () => {
    const send = vi.fn<Send>(async () => "started");
    const queue = renderQueue(props({ runningTurnId: "turn-1", send }));
    act(() => {
      queue.result.current.enqueue("first");
      queue.result.current.enqueue("second");
    });
    const [first, second] = queue.result.current.items;
    act(() => {
      queue.result.current.edit(first!.id, "first, revised");
      queue.result.current.move(second!.id, -1);
    });
    expect(queue.result.current.items.map((item) => item.text)).toEqual([
      "second",
      "first, revised",
    ]);
    act(() => {
      queue.result.current.remove(first!.id);
    });
    expect(queue.result.current.items.map((item) => item.text)).toEqual([
      "second",
    ]);
    expect(send).not.toHaveBeenCalled();
  });
});

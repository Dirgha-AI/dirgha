import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Event, JsonValue } from "../../../generated/app-server";
import { createMemoryNotifier } from "./../osNotifier";
import { NOTIFICATION_PREFS_KEY } from "./../prefs";
import { useApprovalNotifications } from "./../useApprovalNotifications";
import { useInboxRunSignals } from "./useInboxRunSignals";

function completedEvent(turnId: string, status: "completed" | "failed" = "completed"): Event {
  return {
    eventId: `event-${turnId}`,
    sequence: 1,
    type: "turn.completed",
    threadId: "thread-a",
    turnId,
    itemId: null,
    timestamp: "2026-12-19T12:00:00Z",
    payload: {
      turn: {
        id: turnId,
        threadId: "thread-a",
        ordinal: 1,
        prompt: "secret prompt",
        status,
        stopReason: status === "failed" ? "error" : "completed",
        errorCode: status === "failed" ? "E_RATE_LIMIT" : null,
        errorMessage: null,
        startedAt: "2026-12-19T11:59:00Z",
        completedAt: "2026-12-19T12:00:00Z",
      } as unknown as JsonValue,
    },
  };
}

function memoryStorage(patch: Record<string, unknown> = {}) {
  const values = new Map<string, string>();
  if (Object.keys(patch).length > 0) {
    values.set(NOTIFICATION_PREFS_KEY, JSON.stringify(patch));
  }
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

function setup(storage: ReturnType<typeof memoryStorage> = memoryStorage()) {
  let listener: ((event: Event) => void) | null = null;
  const subscribe = vi.fn((fn: (event: Event) => void) => {
    listener = fn;
    return () => {
      listener = null;
    };
  });
  const notifier = createMemoryNotifier();
  const onOpen = vi.fn();
  const view = renderHook(() => {
    const notifications = useApprovalNotifications({
      approvals: [],
      threads: [],
      notifier,
      storage: null,
      now: () => 1000,
      onOpen,
    });
    useInboxRunSignals({
      subscribe,
      record: notifications.record,
      storage,
      now: () => 2000,
    });
    return notifications;
  });
  return {
    ...view,
    emit: (event: Event) => act(() => listener?.(event)),
    subscribe,
    onOpen,
  };
}

describe("useInboxRunSignals", () => {
  it("records live run events into the controller and marks read on open", () => {
    const { result, emit, subscribe, onOpen } = setup();
    expect(subscribe).toHaveBeenCalledTimes(1);
    emit(completedEvent("turn-1"));
    expect(result.current.center.entries).toHaveLength(1);
    const entry = result.current.center.entries[0];
    expect(entry).toMatchObject({
      id: "run:turn-1",
      category: "runFinished",
      read: false,
      target: { threadId: "thread-a", turnId: "turn-1" },
    });
    expect(result.current.unread).toBe(1);

    act(() => result.current.open(entry));
    expect(result.current.center.entries[0].read).toBe(true);
    expect(result.current.unread).toBe(0);
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "thread-a", turnId: "turn-1" }),
    );
  });

  it("does not record entries when their signal category is disabled", () => {
    const storage = memoryStorage({ taskComplete: false });
    const { result, emit } = setup(storage);
    emit(completedEvent("turn-off"));
    expect(result.current.center.entries).toHaveLength(0);
    emit(completedEvent("turn-err", "failed"));
    expect(result.current.center.entries).toHaveLength(1);
    expect(result.current.center.entries[0]).toMatchObject({
      id: "run:turn-err",
      category: "error",
      body: "The run failed with code E_RATE_LIMIT.",
    });
  });

  it("unsubscribes when unmounted", () => {
    const { unmount } = setup();
    unmount();
  });
});

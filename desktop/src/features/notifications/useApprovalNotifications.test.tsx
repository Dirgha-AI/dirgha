import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Approval, Thread } from "../../generated/app-server";
import { createMemoryNotifier } from "./osNotifier";
import { NOTIFICATION_PREFS_KEY, type NotificationPrefs } from "./prefs";
import { useApprovalNotifications } from "./useApprovalNotifications";

function approval(id: string, threadId = "thread-a"): Approval {
  return {
    id,
    threadId,
    turnId: "turn-1",
    itemId: "item-1",
    category: "command",
    status: "pending",
    request: { toolName: "bash" },
    decision: null,
    requestedAt: "2026-12-19T10:00:00Z",
    resolvedAt: null,
  };
}

const THREADS = [{ id: "thread-a", title: "Alpha" }] as Thread[];

function memoryStorage(prefs: Partial<NotificationPrefs> = {}) {
  const values = new Map<string, string>();
  if (Object.keys(prefs).length > 0) {
    values.set(NOTIFICATION_PREFS_KEY, JSON.stringify(prefs));
  }
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

function setup(options: {
  notifier?: ReturnType<typeof createMemoryNotifier>;
  storage?: ReturnType<typeof memoryStorage> | null;
  now?: number;
}) {
  const notifier = options.notifier ?? createMemoryNotifier();
  const onOpen = vi.fn();
  const view = renderHook(
    ({ approvals }: { approvals: Approval[] }) =>
      useApprovalNotifications({
        approvals,
        threads: THREADS,
        notifier,
        storage: options.storage ?? null,
        now: () => options.now ?? 1000,
        onOpen,
      }),
    { initialProps: { approvals: [] as Approval[] } },
  );
  return { ...view, notifier, onOpen };
}

describe("useApprovalNotifications", () => {
  it("announces a new pending approval once and routes a click to its target", async () => {
    const { result, rerender, notifier, onOpen } = setup({});
    rerender({ approvals: [approval("apr-1")] });
    await waitFor(() => expect(result.current.center.entries).toHaveLength(1));
    expect(notifier.sent).toHaveLength(1);
    expect(result.current.unread).toBe(1);

    rerender({ approvals: [approval("apr-1")] });
    await Promise.resolve();
    expect(result.current.center.entries).toHaveLength(1);
    expect(notifier.sent).toHaveLength(1);

    act(() => notifier.activate(notifier.sent[0].target!));
    expect(onOpen).toHaveBeenCalledWith(notifier.sent[0].target);

    act(() => result.current.open(result.current.center.entries[0]));
    expect(result.current.center.entries[0].read).toBe(true);
    expect(result.current.unread).toBe(0);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("exposes a denied permission and keeps the in-app entry", async () => {
    const { result, rerender, notifier } = setup({
      notifier: createMemoryNotifier("denied"),
    });
    rerender({ approvals: [approval("apr-2")] });
    await waitFor(() => expect(result.current.center.entries).toHaveLength(1));
    await waitFor(() => expect(result.current.permission).toBe("denied"));
    expect(notifier.sent).toHaveLength(0);
  });

  it("suppresses the OS alert during quiet hours but records the entry", async () => {
    const { result, rerender, notifier } = setup({
      storage: memoryStorage({
        quietHours: { enabled: true, start: "22:00", end: "07:00" },
      }),
      now: new Date(2026, 11, 19, 23, 15).getTime(),
    });
    rerender({ approvals: [approval("apr-3")] });
    await waitFor(() => expect(result.current.center.entries).toHaveLength(1));
    expect(notifier.sent).toHaveLength(0);
  });

  it("clears and marks all read", async () => {
    const { result, rerender } = setup({});
    rerender({ approvals: [approval("apr-4"), approval("apr-5")] });
    await waitFor(() => expect(result.current.center.entries).toHaveLength(2));
    act(() => result.current.markAllRead());
    expect(result.current.unread).toBe(0);
    act(() => result.current.clear());
    expect(result.current.center.entries).toHaveLength(0);
  });
});

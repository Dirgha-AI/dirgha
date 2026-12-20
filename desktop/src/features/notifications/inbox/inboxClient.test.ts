import { describe, expect, it, vi } from "vitest";

import { notificationCenterReducer, type NotificationEntry } from "../notificationCenter.logic";
import {
  createRuntimeNotificationInboxClient,
  unavailableNotificationInboxClient,
  type NotificationInboxController,
} from "./inboxClient";

function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Title ${id}`,
    body: "Body",
    createdAt: 1000,
    read: false,
    ...patch,
  };
}

function controller(entries: NotificationEntry[], patch: Partial<NotificationInboxController> = {}) {
  const markRead = vi.fn();
  const markUnread = vi.fn();
  const markAllRead = vi.fn();
  const dismiss = vi.fn();
  const clear = vi.fn();
  const value: NotificationInboxController = {
    center: { entries },
    inboxDropped: 0,
    storageOffline: false,
    markRead,
    markUnread,
    markAllRead,
    dismiss,
    clear,
    ...patch,
  };
  return { value, markRead, markUnread, markAllRead, dismiss, clear };
}

describe("runtime inbox adapter", () => {
  it("loads the live controller list and routes actions through it", async () => {
    const c = controller([entry("a"), entry("b", { read: true })]);
    const client = createRuntimeNotificationInboxClient(c.value);
    expect(await client.load()).toEqual({
      kind: "ok",
      entries: c.value.center.entries,
      dropped: 0,
    });

    const marked = await client.dispatch({ type: "mark-read", id: "a" });
    expect(c.markRead).toHaveBeenCalledWith("a");
    expect(marked.kind === "ok" && marked.entries[0].read).toBe(true);

    const unread = await client.dispatch({ type: "mark-unread", id: "b" });
    expect(c.markUnread).toHaveBeenCalledWith("b");
    expect(unread.kind === "ok" && unread.entries[1].read).toBe(false);

    await client.dispatch({ type: "mark-all-read" });
    await client.dispatch({ type: "dismiss", id: "a" });
    await client.dispatch({ type: "clear" });
    expect(c.markAllRead).toHaveBeenCalledTimes(1);
    expect(c.dismiss).toHaveBeenCalledWith("a");
    expect(c.clear).toHaveBeenCalledTimes(1);
  });

  it("fails closed on unsupported adds and an offline empty store", async () => {
    const c = controller([], { storageOffline: true, inboxDropped: 2 });
    const client = createRuntimeNotificationInboxClient(c.value);
    expect((await client.load()).kind).toBe("offline");
    expect((await client.dispatch({ type: "add", entry: entry("x") })).kind).toBe(
      "error",
    );
    expect((await client.dispatch({ type: "dismiss", id: "x" })).kind).toBe("ok");
    expect(notificationCenterReducer({ entries: [] }, { type: "clear" }).entries).toEqual(
      [],
    );
  });

  it("returns the computed next list even before the controller re-renders", async () => {
    const entries = [entry("a"), entry("b")];
    const c = controller(entries);
    const client = createRuntimeNotificationInboxClient(c.value);
    const result = await client.dispatch({ type: "dismiss", id: "a" });
    expect(result).toEqual({
      kind: "ok",
      entries: [entries[1]],
      dropped: 0,
    });
  });

  it("provides a fail-closed default client", async () => {
    expect((await unavailableNotificationInboxClient.load()).kind).toBe("offline");
    expect(
      (await unavailableNotificationInboxClient.dispatch({ type: "clear" })).kind,
    ).toBe("offline");
  });
});

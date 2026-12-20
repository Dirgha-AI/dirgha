import { describe, expect, it } from "vitest";

import type { Approval, Thread } from "../../generated/app-server";
import {
  approvalEntry,
  EMPTY_NOTIFICATION_CENTER,
  MAX_CENTER_ENTRIES,
  notificationCenterReducer,
  unreadCounts,
  type NotificationCenterState,
  type NotificationEntry,
} from "./notificationCenter.logic";

function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Title ${id}`,
    body: "Body",
    createdAt: 1,
    read: false,
    ...patch,
  };
}

function addAll(entries: NotificationEntry[]): NotificationCenterState {
  return entries.reduce(
    (state, next) => notificationCenterReducer(state, { type: "add", entry: next }),
    EMPTY_NOTIFICATION_CENTER,
  );
}

describe("notification center", () => {
  it("lists newest first and replaces a repeated id instead of duplicating", () => {
    let state = addAll([entry("a"), entry("b")]);
    expect(state.entries.map((item) => item.id)).toEqual(["b", "a"]);
    state = notificationCenterReducer(state, {
      type: "add",
      entry: entry("a", { title: "Updated", read: true }),
    });
    expect(state.entries.map((item) => item.id)).toEqual(["a", "b"]);
    expect(state.entries[0]).toMatchObject({ title: "Updated", read: true });
  });

  it("caps the board, dropping the oldest entries", () => {
    const many = Array.from({ length: MAX_CENTER_ENTRIES + 5 }, (_, index) =>
      entry(`e-${index}`),
    );
    const state = addAll(many);
    expect(state.entries).toHaveLength(MAX_CENTER_ENTRIES);
    expect(state.entries[0].id).toBe(`e-${MAX_CENTER_ENTRIES + 4}`);
    expect(state.entries.at(-1)?.id).toBe("e-5");
  });

  it("marks one, marks all, dismisses and clears", () => {
    let state = addAll([
      entry("a", { category: "approval" }),
      entry("b", { category: "runFinished" }),
      entry("c", { category: "error" }),
    ]);
    state = notificationCenterReducer(state, { type: "mark-read", id: "b" });
    expect(state.entries.find((item) => item.id === "b")?.read).toBe(true);
    expect(state.entries.find((item) => item.id === "a")?.read).toBe(false);
    state = notificationCenterReducer(state, { type: "mark-all-read" });
    expect(state.entries.every((item) => item.read)).toBe(true);
    state = notificationCenterReducer(state, { type: "dismiss", id: "a" });
    expect(state.entries.map((item) => item.id)).toEqual(["c", "b"]);
    state = notificationCenterReducer(state, { type: "clear" });
    expect(state).toEqual(EMPTY_NOTIFICATION_CENTER);
  });

  it("counts unread by category", () => {
    const counts = unreadCounts([
      entry("a", { category: "approval" }),
      entry("b", { category: "approval", read: true }),
      entry("c", { category: "approval" }),
      entry("d", { category: "error" }),
      entry("e", { category: "runFinished", read: true }),
    ]);
    expect(counts.total).toBe(3);
    expect(counts.byCategory).toEqual({
      approval: 2,
      runFinished: 0,
      error: 1,
    });
  });

  it("builds an approval entry that points at the exact request", () => {
    const approval = {
      id: "apr-7",
      threadId: "thread-9",
      turnId: "turn-3",
      itemId: "item-4",
      status: "pending",
      request: { toolName: "bash" },
    } as unknown as Approval;
    const thread = { id: "thread-9", title: "Deploy check" } as Thread;
    const built = approvalEntry(approval, thread, 1234);
    expect(built).toMatchObject({
      id: "approval:apr-7",
      category: "approval",
      title: "Approval needed: bash",
      body: "Deploy check is waiting for your decision.",
      createdAt: 1234,
      read: false,
      target: {
        threadId: "thread-9",
        approvalId: "apr-7",
        turnId: "turn-3",
        itemId: "item-4",
      },
    });
  });
});

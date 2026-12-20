import { describe, expect, it, vi } from "vitest";

import type { Approval, Thread } from "../../generated/app-server";
import {
  approvalNotificationRequest,
  approvalTarget,
  deliverApprovalNotification,
} from "./approvalNotifications";
import { applyDeepLink, resolveDeepLink } from "./deepLink";
import type { NotificationEntry } from "./notificationCenter.logic";
import { createMemoryNotifier, type MemoryNotifier } from "./osNotifier";
import { DEFAULT_NOTIFICATION_PREFS, type NotificationPrefs } from "./prefs";
import type { OsNotifier } from "./types";

function approval(id = "apr-1", threadId = "thread-a"): Approval {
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

function thread(id: string, title: string): Thread {
  return { id, title } as Thread;
}

function prefs(patch: Partial<NotificationPrefs> = {}): NotificationPrefs {
  return { ...DEFAULT_NOTIFICATION_PREFS, ...patch };
}

const NOW = new Date(2026, 11, 19, 12, 0).getTime();

describe("delivering an approval notification", () => {
  it("records the in-app entry before asking the OS, then shows it", async () => {
    const order: string[] = [];
    const notifier = createMemoryNotifier();
    const show = notifier.show.bind(notifier);
    notifier.show = async (request) => {
      order.push("show");
      return show(request);
    };
    const entries: NotificationEntry[] = [];
    const result = await deliverApprovalNotification({
      approval: approval(),
      thread: thread("thread-a", "Deploy check"),
      prefs: prefs(),
      notifier,
      now: NOW,
      record: (entry) => {
        order.push("record");
        entries.push(entry);
      },
    });
    expect(order).toEqual(["record", "show"]);
    expect(entries[0].target).toEqual(approvalTarget(approval()));
    expect(result).toMatchObject({ os: "shown", permission: "granted" });
    expect(notifier.sent[0]).toMatchObject({
      id: "approval:apr-1",
      category: "approval",
      silent: true,
      target: {
        threadId: "thread-a",
        approvalId: "apr-1",
        turnId: "turn-1",
        itemId: "item-1",
      },
    });
  });

  it("asks for sound only when the preference allows it", () => {
    const request = approvalNotificationRequest(approval(), thread("thread-a", "T"), true);
    expect(request.silent).toBe(false);
  });

  it("a click on the delivered notification focuses the approval's thread", async () => {
    const notifier: MemoryNotifier = createMemoryNotifier();
    const focused: string[] = [];
    const opened: string[] = [];
    notifier.onClick((target) => {
      const plan = resolveDeepLink(target, {
        threads: [{ id: "thread-a" }, { id: "thread-b" }],
        selectedThreadId: "thread-b",
        destination: "threads",
      });
      void applyDeepLink(plan, {
        navigateToThreads: () => true,
        focusThread: (threadId) => {
          focused.push(threadId);
        },
        openApproval: (approvalId) => {
          opened.push(approvalId);
        },
      });
    });
    const { entry } = await deliverApprovalNotification({
      approval: approval("apr-9", "thread-a"),
      thread: thread("thread-a", "Deploy check"),
      prefs: prefs(),
      notifier,
      now: NOW,
    });
    notifier.activate(entry.target!);
    await Promise.resolve();
    expect(focused).toEqual(["thread-a"]);
    expect(opened).toEqual(["apr-9"]);
  });

  it("handles a denied OS permission honestly: entry kept, no crash", async () => {
    const notifier = createMemoryNotifier("denied");
    const record = vi.fn();
    const result = await deliverApprovalNotification({
      approval: approval(),
      thread: null,
      prefs: prefs(),
      notifier,
      now: NOW,
      record,
    });
    expect(result.os).toBe("denied");
    expect(result.permission).toBe("denied");
    expect(record).toHaveBeenCalledTimes(1);
    expect(notifier.sent).toHaveLength(0);
  });

  it("handles a host without OS notifications", async () => {
    const unsupported: OsNotifier = {
      permission: () => "unsupported",
      show: async () => "unsupported",
      onClick: () => () => undefined,
    };
    const result = await deliverApprovalNotification({
      approval: approval(),
      thread: null,
      prefs: prefs(),
      notifier: unsupported,
      now: NOW,
    });
    expect(result.os).toBe("unsupported");
    expect(result.entry.id).toBe("approval:apr-1");
  });

  it("suppresses the OS alert inside quiet hours but keeps the entry", async () => {
    const notifier = createMemoryNotifier();
    const record = vi.fn();
    const result = await deliverApprovalNotification({
      approval: approval(),
      thread: null,
      prefs: prefs({ quietHours: { enabled: true, start: "22:00", end: "07:00" } }),
      notifier,
      now: new Date(2026, 11, 19, 23, 30).getTime(),
      record,
    });
    expect(result.os).toBe("suppressed");
    expect(result.suppression).toBe("quiet-hours");
    expect(record).toHaveBeenCalledTimes(1);
    expect(notifier.sent).toHaveLength(0);
  });

  it("suppresses the OS alert when the category is switched off", async () => {
    const notifier = createMemoryNotifier();
    const result = await deliverApprovalNotification({
      approval: approval(),
      thread: null,
      prefs: prefs({ approvals: false }),
      notifier,
      now: NOW,
    });
    expect(result).toMatchObject({ os: "suppressed", suppression: "category-disabled" });
    expect(notifier.sent).toHaveLength(0);
  });

  it("reports a notifier that throws as failed instead of rejecting", async () => {
    const broken: OsNotifier = {
      permission: () => "granted",
      show: async () => {
        throw new Error("bridge down");
      },
      onClick: () => () => undefined,
    };
    await expect(
      deliverApprovalNotification({
        approval: approval(),
        thread: null,
        prefs: prefs(),
        notifier: broken,
        now: NOW,
      }),
    ).resolves.toMatchObject({ os: "failed" });
  });
});

import { vi } from "vitest";

import {
  boundNotificationEntries,
  notificationCenterReducer,
  type NotificationCenterAction,
  type NotificationEntry,
} from "../notificationCenter.logic";
import {
  NOTIFICATION_INBOX_KEY,
  NOTIFICATION_INBOX_VERSION,
  type InboxStorage,
} from "./inboxStore";
import type {
  NotificationInboxActionResult,
  NotificationInboxClient,
  NotificationInboxLoadResult,
} from "./inboxTypes";

export function installWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const limit = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: limit ? width <= Number(limit[1]) : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

export function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Approval needed: ${id}`,
    body: `Thread ${id} is waiting for your decision.`,
    target: { threadId: `thread-${id}`, approvalId: id },
    createdAt: new Date(2026, 11, 19, 12, 0).getTime(),
    read: false,
    ...patch,
  };
}

export class FakeClient implements NotificationInboxClient {
  entries: NotificationEntry[];
  dropped = 0;
  loadResult: NotificationInboxLoadResult | null = null;
  loadCalls = 0;

  constructor(entries: NotificationEntry[]) {
    this.entries = entries;
  }

  load = vi.fn(async (): Promise<NotificationInboxLoadResult> => {
    this.loadCalls += 1;
    if (this.loadResult) return this.loadResult;
    return { kind: "ok", entries: this.entries.slice(), dropped: this.dropped };
  });

  dispatch = vi.fn(
    async (action: NotificationCenterAction): Promise<NotificationInboxActionResult> => {
      const reduced = notificationCenterReducer({ entries: this.entries }, action);
      this.entries = boundNotificationEntries(reduced.entries);
      return { kind: "ok", entries: this.entries.slice(), dropped: this.dropped };
    },
  );
}

export function memoryStorage(entries: unknown[]): InboxStorage {
  const values = new Map<string, string>([
    [
      NOTIFICATION_INBOX_KEY,
      JSON.stringify({ version: NOTIFICATION_INBOX_VERSION, entries }),
    ],
  ]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

import { describe, expect, it } from "vitest";

import {
  boundNotificationEntries,
  MAX_CENTER_ENTRIES,
  notificationCenterReducer,
  type NotificationEntry,
} from "../notificationCenter.logic";
import {
  createLocalNotificationInboxClient,
  loadInboxFromStorage,
  NOTIFICATION_INBOX_KEY,
  NOTIFICATION_INBOX_VERSION,
  parseStoredInbox,
  saveInboxToStorage,
  serializeInbox,
  type InboxStorage,
} from "./inboxStore";

function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Title ${id}`,
    body: `Body ${id}`,
    target: { threadId: `thread-${id}` },
    createdAt: 1000,
    read: false,
    ...patch,
  };
}

function memoryStorage(initial: Record<string, string> = {}): InboxStorage & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

function stored(entries: unknown[]): string {
  return JSON.stringify({ version: NOTIFICATION_INBOX_VERSION, entries });
}

describe("bounded notification entries", () => {
  it("drops the oldest read entries first and keeps unread entries", () => {
    const entries = [
      entry("new-unread", { createdAt: 500, read: false }),
      entry("mid-read", { createdAt: 400, read: true }),
      entry("old-read", { createdAt: 100, read: true }),
      entry("old-unread", { createdAt: 50, read: false }),
    ];
    const bounded = boundNotificationEntries(entries, 2);
    expect(bounded.map((item) => item.id)).toEqual(["new-unread", "old-unread"]);
    expect(entries).toHaveLength(4);
  });

  it("falls back to dropping the oldest unread when every entry is unread", () => {
    const entries = [
      entry("new", { createdAt: 300 }),
      entry("mid", { createdAt: 200 }),
      entry("old", { createdAt: 100 }),
    ];
    expect(boundNotificationEntries(entries, 2).map((item) => item.id)).toEqual([
      "new",
      "mid",
    ]);
    expect(boundNotificationEntries(entries, 0)).toEqual([]);
  });

  it("marks read and unread through the shared reducer", () => {
    let state = { entries: [entry("a"), entry("b", { read: true })] };
    state = notificationCenterReducer(state, { type: "mark-unread", id: "b" });
    expect(state.entries.every((item) => !item.read)).toBe(true);
    state = notificationCenterReducer(state, { type: "mark-read", id: "a" });
    expect(state.entries.find((item) => item.id === "a")?.read).toBe(true);
  });
});

describe("stored inbox validation", () => {
  it("drops corrupt records and counts them without throwing", () => {
    const payload = stored([
      entry("valid"),
      { id: "no-category", title: "x", body: "", createdAt: 1, read: false },
      { ...entry("bad-title"), title: "  " },
      { ...entry("bad-time"), createdAt: Number.POSITIVE_INFINITY },
      { ...entry("bad-target"), target: { threadId: 7 } },
      "not-an-object",
      entry("valid"),
    ]);
    const parsed = parseStoredInbox(payload);
    expect(parsed.entries.map((item) => item.id)).toEqual(["valid"]);
    expect(parsed.dropped).toBe(6);
  });

  it("treats unreadable or wrong-version payloads as one dropped record", () => {
    expect(parseStoredInbox(null)).toEqual({ entries: [], dropped: 0 });
    expect(parseStoredInbox("")).toEqual({ entries: [], dropped: 0 });
    expect(parseStoredInbox("{not json")).toEqual({ entries: [], dropped: 1 });
    expect(parseStoredInbox(JSON.stringify({ version: 99, entries: [] }))).toEqual({
      entries: [],
      dropped: 1,
    });
    expect(parseStoredInbox(JSON.stringify({ version: 1, entries: "nope" }))).toEqual({
      entries: [],
      dropped: 1,
    });
  });

  it("bounds oversized stored lists on read", () => {
    const entries = Array.from({ length: MAX_CENTER_ENTRIES + 3 }, (_, index) =>
      entry(`e-${index}`, { createdAt: index, read: true }),
    );
    const parsed = parseStoredInbox(stored(entries));
    expect(parsed.entries).toHaveLength(MAX_CENTER_ENTRIES);
    expect(parsed.dropped).toBe(3);
    expect(parsed.entries.some((item) => item.id === "e-0")).toBe(false);
    expect(parsed.entries.some((item) => item.id === "e-52")).toBe(true);
  });

  it("writes a bounded versioned record", () => {
    const entries = Array.from({ length: MAX_CENTER_ENTRIES + 2 }, (_, index) =>
      entry(`e-${index}`, { createdAt: index }),
    );
    const serialized = JSON.parse(serializeInbox(entries));
    expect(serialized.version).toBe(NOTIFICATION_INBOX_VERSION);
    expect(serialized.entries).toHaveLength(MAX_CENTER_ENTRIES);
  });
});

describe("local inbox client", () => {
  it("returns an honest empty result and persists read, unread, dismiss and clear", async () => {
    const storage = memoryStorage();
    const client = createLocalNotificationInboxClient(storage);
    expect(await client.load()).toEqual({ kind: "ok", entries: [], dropped: 0 });

    await client.dispatch({ type: "add", entry: entry("a") });
    await client.dispatch({ type: "add", entry: entry("b", { read: true }) });
    let result = await client.dispatch({ type: "mark-read", id: "a" });
    expect(result.kind === "ok" && result.entries.find((item) => item.id === "a")?.read).toBe(true);
    result = await client.dispatch({ type: "mark-unread", id: "b" });
    expect(result.kind === "ok" && result.entries.find((item) => item.id === "b")?.read).toBe(false);
    result = await client.dispatch({ type: "dismiss", id: "a" });
    expect(result.kind === "ok" && result.entries.map((item) => item.id)).toEqual(["b"]);
    result = await client.dispatch({ type: "clear" });
    expect(result).toEqual({ kind: "ok", entries: [], dropped: 0 });
    expect(storage.values.get(NOTIFICATION_INBOX_KEY)).toContain('"entries":[]');
  });

  it("reports corrupt records on load and never crashes", async () => {
    const storage = memoryStorage({
      [NOTIFICATION_INBOX_KEY]: stored([entry("a"), { bogus: true }]),
    });
    const client = createLocalNotificationInboxClient(storage);
    const result = await client.load();
    expect(result).toMatchObject({
      kind: "ok",
      dropped: 1,
      entries: [expect.objectContaining({ id: "a" })],
    });
  });

  it("reports offline when storage cannot be read or written", async () => {
    const throwingRead: InboxStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => undefined,
    };
    expect((await createLocalNotificationInboxClient(throwingRead).load()).kind).toBe(
      "offline",
    );
    expect(loadInboxFromStorage(null).kind).toBe("offline");

    const throwingWrite: InboxStorage = {
      getItem: () => stored([entry("a")]),
      setItem: () => {
        throw new Error("quota");
      },
    };
    const result = await createLocalNotificationInboxClient(throwingWrite).dispatch({
      type: "mark-read",
      id: "a",
    });
    expect(result.kind).toBe("offline");
    expect(saveInboxToStorage(throwingWrite, [])).toBe(false);
  });
});

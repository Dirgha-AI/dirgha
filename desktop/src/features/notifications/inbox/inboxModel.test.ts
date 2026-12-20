import { describe, expect, it } from "vitest";

import type { NotificationEntry } from "../notificationCenter.logic";
import {
  bodyPreview,
  deepLinkFor,
  filterInboxEntries,
  formatInboxTimestamp,
  inboxUnreadTotal,
  matchesInboxQuery,
} from "./inboxModel";
import { inboxLayoutAt } from "./inboxTypes";

function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Approval ${id}`,
    body: `Thread ${id} is waiting for your decision.`,
    target: { threadId: `thread-${id}` },
    createdAt: 1000,
    read: false,
    ...patch,
  };
}

describe("inbox layout", () => {
  it("maps the three checked widths to compact, medium and wide", () => {
    expect(inboxLayoutAt(320)).toBe("compact");
    expect(inboxLayoutAt(600)).toBe("compact");
    expect(inboxLayoutAt(768)).toBe("medium");
    expect(inboxLayoutAt(900)).toBe("medium");
    expect(inboxLayoutAt(1440)).toBe("wide");
    expect(inboxLayoutAt(Number.NaN)).toBe("compact");
  });
});

describe("inbox filtering and search", () => {
  const entries = [
    entry("a", { title: "Approval needed: bash", body: "Deploy check", createdAt: 300 }),
    entry("b", {
      category: "runFinished",
      title: "Run finished",
      body: "Tests passed",
      read: true,
      createdAt: 200,
    }),
    entry("c", {
      category: "error",
      title: "Connection failed",
      body: "The deploy server refused",
      createdAt: 100,
    }),
  ];

  it("filters by all, unread and kind, newest first", () => {
    expect(filterInboxEntries(entries, { filter: "all" }).map((item) => item.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(filterInboxEntries(entries, { filter: "unread" }).map((item) => item.id)).toEqual([
      "a",
      "c",
    ]);
    expect(
      filterInboxEntries(entries, { filter: "runFinished" }).map((item) => item.id),
    ).toEqual(["b"]);
    expect(filterInboxEntries(entries, { filter: "approval" }).map((item) => item.id)).toEqual([
      "a",
    ]);
    expect(filterInboxEntries(entries, { filter: "error" }).map((item) => item.id)).toEqual([
      "c",
    ]);
  });

  it("searches title and body case-insensitively within the active filter", () => {
    expect(
      filterInboxEntries(entries, { filter: "all", search: "DEPLOY" }).map((item) => item.id),
    ).toEqual(["a", "c"]);
    expect(
      filterInboxEntries(entries, { filter: "error", search: "deploy" }).map((item) => item.id),
    ).toEqual(["c"]);
    expect(filterInboxEntries(entries, { filter: "all", search: "  " })).toHaveLength(3);
    expect(matchesInboxQuery(entries[1], { filter: "unread", search: "" })).toBe(false);
  });

  it("counts unread totals", () => {
    expect(inboxUnreadTotal(entries)).toBe(2);
    expect(inboxUnreadTotal([])).toBe(0);
  });

  it("builds short previews and safe timestamps", () => {
    expect(bodyPreview("  a   b  ")).toBe("a b");
    expect(bodyPreview("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
    expect(formatInboxTimestamp(Number.NaN)).toBe("");
  });
});

describe("inbox deep links", () => {
  it("extracts a session link, with an optional related file", () => {
    const item = entry("a", {
      target: {
        threadId: " thread-1 ",
        approvalId: "apr-1",
        filePath: " src/app.ts ",
      },
    });
    expect(deepLinkFor(item)).toEqual({
      kind: "session",
      threadId: "thread-1",
      filePath: "src/app.ts",
      approvalId: "apr-1",
    });
  });

  it("extracts a file-only link and rejects empty targets", () => {
    expect(
      deepLinkFor(entry("f", { target: { filePath: "README.md" } })),
    ).toEqual({ kind: "file", filePath: "README.md" });
    expect(deepLinkFor(entry("n", { target: undefined }))).toBeNull();
    expect(deepLinkFor(entry("e", { target: { threadId: "  ", filePath: " " } }))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../session.js";
import {
  buildSessionTimeline,
  findInEntries,
  messageText,
} from "../session-timeline.js";

const entries: SessionEntry[] = [
  { type: "title", ts: "2027-01-01T00:00:00Z", title: "Fix queue" },
  {
    type: "message",
    ts: "2027-01-01T00:00:01Z",
    message: { role: "user", content: "please fix the flaky unit test" },
  },
  {
    type: "message",
    ts: "2027-01-01T00:00:02Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "on it: patching the retry loop" }],
    },
  },
  { type: "model_change", ts: "2027-01-01T00:00:03Z", from: "a", to: "b" },
  { type: "branch", ts: "2027-01-01T00:00:04Z", parentId: "root", name: "fix" },
  {
    type: "usage",
    ts: "2027-01-01T00:00:05Z",
    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0 },
  },
];

describe("session timeline and find", () => {
  it("builds a timeline in entry order and honours the limit", () => {
    const timeline = buildSessionTimeline(entries);
    expect(timeline.map((i) => i.kind)).toEqual([
      "title",
      "message",
      "message",
      "model",
      "branch",
      "usage",
    ]);
    expect(timeline[1]).toEqual({
      ts: "2027-01-01T00:00:01Z",
      kind: "message",
      role: "user",
      preview: "please fix the flaky unit test",
    });
    expect(timeline[2]?.preview).toBe("on it: patching the retry loop");
    expect(timeline[3]?.preview).toBe("a → b");
    expect(timeline[4]?.preview).toBe("fix (parent root)");

    const tail = buildSessionTimeline(entries, 2);
    expect(tail.map((i) => i.kind)).toEqual(["branch", "usage"]);
  });

  it("finds messages case-insensitively with a snippet", () => {
    const hits = findInEntries("sess-1", entries, "FLAKY");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe("sess-1");
    expect(hits[0]?.role).toBe("user");
    expect(hits[0]?.snippet).toContain("fix the flaky unit test");

    const partsHits = findInEntries("sess-1", entries, "retry loop");
    expect(partsHits[0]?.role).toBe("assistant");

    expect(findInEntries("sess-1", entries, "no such text")).toEqual([]);
    expect(findInEntries("sess-1", entries, "   ")).toEqual([]);
    expect(findInEntries("sess-1", entries, "t", 1)).toHaveLength(1);
  });

  it("flattens string and content-part message text", () => {
    expect(messageText("plain")).toBe("plain");
    expect(
      messageText([
        { type: "text", text: "one" },
        { type: "text", text: "two" },
      ]),
    ).toBe("one two");
    expect(messageText(null)).toBe("");
  });
});

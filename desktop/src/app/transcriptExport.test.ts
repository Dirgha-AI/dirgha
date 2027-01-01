import { describe, expect, it } from "vitest";

import type { Item, Turn } from "../generated/app-server";
import {
  buildTranscript,
  transcriptFilename,
  transcriptJson,
  transcriptMarkdown,
} from "./transcriptExport";

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    threadId: "thread-1",
    ordinal: 1,
    prompt: "Fix the tests",
    status: "completed",
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: "2027-01-01T00:00:00Z",
    completedAt: "2027-01-01T00:01:00Z",
    ...overrides,
  } as Turn;
}

function item(overrides: Partial<Item> = {}): Item {
  return {
    id: "item-1",
    threadId: "thread-1",
    turnId: "turn-1",
    ordinal: 1,
    kind: "assistant_message",
    status: "completed",
    summary: "Done, tests pass.",
    payload: {},
    createdAt: "2027-01-01T00:00:10Z",
    updatedAt: "2027-01-01T00:00:10Z",
    ...overrides,
  } as Item;
}

describe("transcript export", () => {
  it("orders turns and items and attaches items to their turn", () => {
    const transcript = buildTranscript(
      { threadId: "thread-1", title: "Refund flow" },
      [turn({ id: "turn-2", ordinal: 2, prompt: "Ship it" }), turn()],
      [
        item({ id: "item-2", ordinal: 2, summary: "second" }),
        item({ id: "item-1", ordinal: 1 }),
        item({ id: "item-3", turnId: "turn-2", summary: "shipped" }),
      ],
      "2027-01-01T01:00:00Z",
    );
    expect(transcript.turns.map((entry) => entry.turnId)).toEqual([
      "turn-1",
      "turn-2",
    ]);
    expect(transcript.turns[0]?.items.map((entry) => entry.id)).toEqual([
      "item-1",
      "item-2",
    ]);
    expect(transcript.turns[1]?.items[0]?.summary).toBe("shipped");
    expect(transcript.exportedAt).toBe("2027-01-01T01:00:00Z");
  });

  it("exports Markdown with a prompt and item summary per turn", () => {
    const transcript = buildTranscript(
      { title: "Refund flow" },
      [turn()],
      [item()],
      "2027-01-01T01:00:00Z",
    );
    const markdown = transcriptMarkdown(transcript);
    expect(markdown).toContain("# Refund flow");
    expect(markdown).toContain("## Turn 1 · completed");
    expect(markdown).toContain("**Prompt**");
    expect(markdown).toContain("Fix the tests");
    expect(markdown).toContain("### assistant_message · completed");
    expect(markdown).toContain("Done, tests pass.");
  });

  it("exports JSON that round-trips to the same transcript", () => {
    const transcript = buildTranscript(
      { threadId: "thread-1", title: "Refund flow" },
      [turn()],
      [item()],
      "2027-01-01T01:00:00Z",
    );
    const json = transcriptJson(transcript);
    expect(JSON.parse(json)).toEqual(transcript);
  });

  it("mints a safe file name from the title", () => {
    expect(transcriptFilename("Refund flow: v2 / draft!", "md")).toBe(
      "transcript-refund-flow-v2-draft.md",
    );
    expect(transcriptFilename("", "json")).toBe("transcript-session.json");
  });
});

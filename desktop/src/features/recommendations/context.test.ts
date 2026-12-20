import { describe, expect, it } from "vitest";

import type { Item, Turn } from "../../generated/app-server";
import {
  buildRecommendationContext,
  hasActiveTurn,
  latestFinishedTurn,
} from "./context";

function turn(
  id: string,
  ordinal: number,
  status: Turn["status"],
  prompt = "Repair the projection",
): Turn {
  return {
    id,
    threadId: "thread-1",
    ordinal,
    prompt,
    status,
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-12-19T10:00:00Z",
    completedAt:
      status === "completed" || status === "failed" ? "2026-12-19T10:01:00Z" : null,
  };
}

function item(
  id: string,
  ordinal: number,
  kind: Item["kind"],
  payload: Item["payload"] = {},
  status: Item["status"] = "completed",
  turnId = "turn-2",
): Item {
  return {
    id,
    threadId: "thread-1",
    turnId,
    ordinal,
    kind,
    status,
    summary: `${kind} ${id}`,
    payload,
    createdAt: "2026-12-19T10:00:30Z",
    updatedAt: "2026-12-19T10:00:40Z",
  };
}

function editItem(
  id: string,
  ordinal: number,
  path: string,
  turnId = "turn-2",
): Item {
  return item(
    id,
    ordinal,
    "tool_call",
    {
      callId: `call-${ordinal}`,
      name: "edit",
      detail: path,
      activity: { kind: "edit", label: "Edit", subject: path },
    },
    "completed",
    turnId,
  );
}

describe("latestFinishedTurn", () => {
  it("returns the newest Turn only when it finished", () => {
    expect(
      latestFinishedTurn([turn("turn-1", 1, "completed"), turn("turn-2", 2, "completed")])
        ?.id,
    ).toBe("turn-2");
    expect(latestFinishedTurn([turn("turn-1", 1, "running")])).toBeNull();
    expect(
      latestFinishedTurn([turn("turn-1", 1, "completed"), turn("turn-2", 2, "running")]),
    ).toBeNull();
    expect(
      latestFinishedTurn([turn("turn-1", 1, "completed"), turn("turn-2", 2, "failed")])
        ?.id,
    ).toBe("turn-2");
    expect(latestFinishedTurn([])).toBeNull();
  });
});

describe("hasActiveTurn", () => {
  it("counts queued, running and waiting Turns", () => {
    expect(hasActiveTurn([])).toBe(false);
    expect(hasActiveTurn([turn("turn-1", 1, "completed")])).toBe(false);
    expect(hasActiveTurn([turn("turn-1", 1, "queued")])).toBe(true);
    expect(hasActiveTurn([turn("turn-1", 1, "waiting_approval")])).toBe(true);
  });
});

describe("buildRecommendationContext", () => {
  it("collects changed paths from edit activity and change items, in order", () => {
    const context = buildRecommendationContext(turn("turn-2", 2, "completed"), [
      editItem("item-1", 1, "src/a.ts"),
      item("item-2", 2, "file_change", { path: "src/b.ts" }),
      editItem("item-3", 3, "src/a.ts"),
      item("item-4", 4, "diff", { path: "src/c.ts" }),
    ]);
    expect(context.changedFiles).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(context.hasDiff).toBe(true);
    expect(context.testOutcome).toBeNull();
    expect(context.failed).toBe(false);
    expect(context.status).toBe("completed");
  });

  it("reads the last command and the last test result", () => {
    const context = buildRecommendationContext(turn("turn-2", 2, "completed"), [
      item("item-1", 1, "command_execution", {
        activity: { kind: "run", label: "Run", subject: "npm test" },
      }),
      item("item-2", 2, "test_result", {}, "failed"),
      item("item-3", 3, "test_result", {}, "completed"),
    ]);
    expect(context.lastCommand).toBe("npm test");
    expect(context.testOutcome).toBe("passed");
  });

  it("marks a Turn failed by its status or by a non-warning error", () => {
    expect(
      buildRecommendationContext(turn("turn-2", 2, "failed"), []).failed,
    ).toBe(true);
    expect(
      buildRecommendationContext(turn("turn-2", 2, "completed"), [
        item("item-1", 1, "error", { text: "fatal" }),
      ]).failed,
    ).toBe(true);
    expect(
      buildRecommendationContext(turn("turn-2", 2, "completed"), [
        item("item-1", 1, "error", { text: "heads up", severity: "warning" }),
      ]).failed,
    ).toBe(false);
  });

  it("ignores other Turns' items and caps the changed-file list", () => {
    const context = buildRecommendationContext(turn("turn-2", 2, "completed"), [
      editItem("other-1", 1, "src/other.ts", "turn-1"),
      ...Array.from({ length: 9 }, (_, index) =>
        editItem(`item-${index + 2}`, index + 2, `src/file-${index}.ts`),
      ),
    ]);
    expect(context.changedFiles).toHaveLength(6);
    expect(context.changedFiles).not.toContain("src/other.ts");
  });

  it("keeps the instruction short and the status honest", () => {
    const long = "x".repeat(900);
    const context = buildRecommendationContext(
      turn("turn-2", 2, "interrupted", long),
      [],
    );
    expect(context.instruction.length).toBe(400);
    expect(context.status).toBe("interrupted");
    expect(context.turnId).toBe("turn-2");
  });
});

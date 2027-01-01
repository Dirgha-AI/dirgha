import { describe, expect, it } from "vitest";

import type { Thread } from "../../generated/app-server";
import { flattenSubagentTree, subagentTree } from "./subagentTree.logic";

function thread(id: string, parentThreadId: string | null, updatedAt = "2026-12-01T00:00:00Z"): Thread {
  return {
    id,
    parentThreadId,
    title: `Thread ${id}`,
    status: "idle",
    updatedAt,
  } as Thread;
}

describe("subagentTree", () => {
  it("builds children and grandchildren under the given parent", () => {
    const threads = [
      thread("root", null),
      thread("child-a", "root", "2026-12-02T00:00:00Z"),
      thread("child-b", "root"),
      thread("grandchild", "child-a"),
      thread("other-root", null),
    ];

    const tree = subagentTree(threads, "root");

    expect(tree.map((node) => node.thread.id)).toEqual(["child-a", "child-b"]);
    expect(tree[0]?.depth).toBe(1);
    expect(tree[0]?.children.map((node) => node.thread.id)).toEqual(["grandchild"]);
    expect(tree[0]?.children[0]?.depth).toBe(2);
    expect(flattenSubagentTree(tree).map((node) => node.thread.id)).toEqual([
      "child-a",
      "grandchild",
      "child-b",
    ]);
  });

  it("returns nothing for a thread with no children", () => {
    expect(subagentTree([thread("root", null)], "root")).toEqual([]);
  });

  it("terminates on a parent loop instead of walking forever", () => {
    const threads = [thread("a", "b"), thread("b", "a"), thread("c", "c")];
    const tree = subagentTree(threads, "a");
    expect(tree.map((node) => node.thread.id)).toEqual(["b"]);
    expect(tree[0]?.children).toEqual([]);
  });
});

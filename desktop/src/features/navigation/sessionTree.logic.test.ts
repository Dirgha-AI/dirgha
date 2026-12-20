import { describe, expect, it } from "vitest";

import type { Thread, ThreadStatus } from "../../generated/app-server";
import {
  buildSessionForest,
  cyclicThreadIds,
  flattenSessionForest,
  isThreadUnread,
  matchesThreadQuery,
  moveSessionFocus,
  parentSessionRowId,
  selectVisibleRoots,
  sessionTreeIndent,
  statusTone,
} from "./sessionTree.logic";

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    projectId: "project-1",
    parentThreadId: null,
    title: overrides.id,
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/workspace",
    worktreePath: null,
    createdAt: "2026-07-16T00:00:00Z",
    updatedAt: "2026-07-16T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

describe("buildSessionForest", () => {
  it("nests children under their parent, newest first, with grandchildren", () => {
    const forest = buildSessionForest([
      makeThread({ id: "parent", updatedAt: "2026-07-16T00:00:00Z" }),
      makeThread({
        id: "older-child",
        parentThreadId: "parent",
        updatedAt: "2026-07-16T01:00:00Z",
      }),
      makeThread({
        id: "newer-child",
        parentThreadId: "parent",
        updatedAt: "2026-07-16T02:00:00Z",
      }),
      makeThread({
        id: "grandchild",
        parentThreadId: "newer-child",
        updatedAt: "2026-07-16T03:00:00Z",
      }),
    ]);

    expect(forest).toHaveLength(1);
    expect(forest[0].thread.id).toBe("parent");
    expect(forest[0].detached).toBe(false);
    expect(forest[0].children.map((node) => node.thread.id)).toEqual([
      "newer-child",
      "older-child",
    ]);
    expect(forest[0].children[0].children[0].thread.id).toBe("grandchild");

    const rows = flattenSessionForest(forest);
    expect(rows.map((row) => [row.thread.id, row.depth])).toEqual([
      ["parent", 0],
      ["newer-child", 1],
      ["grandchild", 2],
      ["older-child", 1],
    ]);
  });

  it("keeps a Session whose parent is missing as a detached root", () => {
    const forest = buildSessionForest([
      makeThread({ id: "orphan", parentThreadId: "gone" }),
    ]);

    expect(forest).toHaveLength(1);
    expect(forest[0].thread.id).toBe("orphan");
    expect(forest[0].detached).toBe(true);
    expect(flattenSessionForest(forest)).toHaveLength(1);
  });

  it("never loops on a Session that names itself as its parent", () => {
    const forest = buildSessionForest([
      makeThread({ id: "self", parentThreadId: "self" }),
    ]);

    expect(forest.map((node) => node.thread.id)).toEqual(["self"]);
    expect(forest[0].detached).toBe(true);
    expect(flattenSessionForest(forest).map((row) => row.thread.id)).toEqual([
      "self",
    ]);
  });

  it("breaks a two-Session loop into roots and keeps inbound children attached", () => {
    const threads = [
      makeThread({ id: "a", parentThreadId: "b" }),
      makeThread({ id: "b", parentThreadId: "a" }),
      makeThread({ id: "into-loop", parentThreadId: "a" }),
    ];
    const forest = buildSessionForest(threads);
    const ids = flattenSessionForest(forest).map((row) => row.thread.id);

    expect(new Set(ids)).toEqual(new Set(["a", "b", "into-loop"]));
    expect(ids).toHaveLength(3);
    expect(forest.map((node) => node.thread.id).sort()).toEqual(["a", "b"]);
    const loopRoot = forest.find((node) => node.thread.id === "a");
    expect(loopRoot?.detached).toBe(true);
    expect(loopRoot?.children.map((node) => node.thread.id)).toEqual([
      "into-loop",
    ]);
    expect(cyclicThreadIds(threads)).toEqual(new Set(["a", "b"]));
  });

  it("renders a duplicate id once", () => {
    const forest = buildSessionForest([
      makeThread({ id: "same", title: "first" }),
      makeThread({ id: "same", title: "second" }),
    ]);
    const rows = flattenSessionForest(forest);
    expect(rows).toHaveLength(1);
    expect(rows[0].thread.title).toBe("first");
  });

  it("indexes a long chain that ends in a loop without hanging", () => {
    const threads: Thread[] = [];
    const total = 2000;
    for (let index = 0; index < total; index += 1) {
      const parent =
        index === total - 1 ? String(total - 2) : String(index + 1);
      threads.push(makeThread({ id: String(index), parentThreadId: parent }));
    }

    const rows = flattenSessionForest(buildSessionForest(threads));
    expect(rows).toHaveLength(total);
    expect(new Set(rows.map((row) => row.thread.id)).size).toBe(total);
  });
});

describe("flattenSessionForest", () => {
  const threads = [
    makeThread({ id: "root" }),
    makeThread({ id: "child", parentThreadId: "root" }),
    makeThread({ id: "hidden-grandchild", parentThreadId: "child" }),
    makeThread({ id: "sibling" }),
  ];

  it("hides children of a collapsed branch and nothing else", () => {
    const rows = flattenSessionForest(buildSessionForest(threads), {
      collapsed: new Set(["root"]),
    });

    expect(rows.map((row) => row.thread.id)).toEqual(["root", "sibling"]);
    expect(rows[0].hasChildren).toBe(true);
    expect(rows[0].expanded).toBe(false);
    expect(rows[1].hasChildren).toBe(false);
  });

  it("defaults to expanded", () => {
    const rows = flattenSessionForest(buildSessionForest(threads));
    expect(rows.map((row) => row.thread.id)).toEqual([
      "root",
      "child",
      "hidden-grandchild",
      "sibling",
    ]);
    expect(rows[0].expanded).toBe(true);
  });

  it("keeps the ancestors of a matching child and reveals them", () => {
    const rows = flattenSessionForest(buildSessionForest(threads), {
      collapsed: new Set(["root", "child"]),
      query: "hidden-grand",
    });

    expect(rows.map((row) => [row.thread.id, row.matched])).toEqual([
      ["root", false],
      ["child", false],
      ["hidden-grandchild", true],
    ]);
    expect(rows[0].expanded).toBe(true);
    expect(rows[1].expanded).toBe(true);
    expect(rows[0].rootId).toBe("root");
    expect(rows[2].parentId).toBe("child");
  });

  it("matches title and workspace path, case-insensitively", () => {
    const workspaceThreads = [
      makeThread({ id: "by-path", workspacePath: "/work/NEEDLE-repo" }),
      makeThread({ id: "by-title", title: "Needle in a haystack" }),
      makeThread({ id: "neither", title: "Something else" }),
    ];
    const rows = flattenSessionForest(buildSessionForest(workspaceThreads), {
      query: "needle",
    });
    expect(rows.map((row) => row.thread.id).sort()).toEqual([
      "by-path",
      "by-title",
    ]);
  });

  it("returns no rows when nothing matches", () => {
    expect(
      flattenSessionForest(buildSessionForest(threads), { query: "zzz" }),
    ).toEqual([]);
  });

  it("fails closed on a hand-built forest that already contains a loop", () => {
    const cyclicNode = makeThread({ id: "loop" });
    const forest = [
      {
        thread: cyclicNode,
        detached: false,
        children: [] as never[],
      },
    ];
    // A node that lists itself as a child is not reachable from the public
    // builder, but the flatten walk must still terminate.
    forest[0].children.push(forest[0] as never);
    const rows = flattenSessionForest(forest);
    expect(rows.map((row) => row.thread.id)).toEqual(["loop"]);
  });
});

describe("unread marks", () => {
  it("marks a Session unread only after a recorded visit older than its update", () => {
    const thread = makeThread({ id: "t", updatedAt: "2026-07-16T02:00:00Z" });
    expect(isThreadUnread(thread, { t: "2026-07-16T01:00:00Z" })).toBe(true);
    expect(isThreadUnread(thread, { t: "2026-07-16T02:00:00Z" })).toBe(false);
    expect(isThreadUnread(thread, { t: "2026-07-16T03:00:00Z" })).toBe(false);
    expect(isThreadUnread(thread, {})).toBe(false);
    expect(isThreadUnread(thread)).toBe(false);
    expect(
      isThreadUnread({ ...thread, status: "archived" }, {
        t: "2026-07-16T01:00:00Z",
      }),
    ).toBe(false);
  });

  it("rolls an unread descendant up to a collapsed parent", () => {
    const threads = [
      makeThread({ id: "parent" }),
      makeThread({
        id: "child",
        parentThreadId: "parent",
        updatedAt: "2026-07-16T05:00:00Z",
      }),
    ];
    const seenAt = { child: "2026-07-16T04:00:00Z" };

    const expanded = flattenSessionForest(buildSessionForest(threads), {
      seenAt,
    });
    expect(expanded[0].unread).toBe(false);
    expect(expanded[0].unreadDescendants).toBe(1);
    expect(expanded[1].unread).toBe(true);

    const collapsed = flattenSessionForest(buildSessionForest(threads), {
      seenAt,
      collapsed: new Set(["parent"]),
    });
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].unread).toBe(true);
    expect(collapsed[0].unreadDescendants).toBe(1);
  });
});

describe("status tones", () => {
  it("maps every server status to a badge tone", () => {
    const expected: Array<[ThreadStatus, string]> = [
      ["running", "running"],
      ["idle", "idle"],
      ["failed", "error"],
      ["waiting", "waiting"],
      ["archived", "archived"],
    ];
    for (const [status, tone] of expected) {
      expect(statusTone(status)).toBe(tone);
    }
  });
});

describe("keyboard helpers", () => {
  const rows = flattenSessionForest(
    buildSessionForest([
      makeThread({ id: "root", updatedAt: "2026-07-16T03:00:00Z" }),
      makeThread({
        id: "child",
        parentThreadId: "root",
        updatedAt: "2026-07-16T02:00:00Z",
      }),
      makeThread({ id: "leaf", updatedAt: "2026-07-16T01:00:00Z" }),
    ]),
  );

  it("moves without wrapping and lands on the first row when lost", () => {
    expect(rows.map((row) => row.thread.id)).toEqual(["root", "child", "leaf"]);
    expect(moveSessionFocus(rows, "root", 1)).toBe("child");
    expect(moveSessionFocus(rows, "leaf", 1)).toBe("leaf");
    expect(moveSessionFocus(rows, "root", -1)).toBe("root");
    expect(moveSessionFocus(rows, "missing", 1)).toBe("root");
    expect(moveSessionFocus(rows, null, 1)).toBe("root");
    expect(moveSessionFocus([], "root", 1)).toBeNull();
  });

  it("finds the visible parent row for ArrowLeft", () => {
    expect(parentSessionRowId(rows, "child")).toBe("root");
    expect(parentSessionRowId(rows, "root")).toBeNull();
    expect(parentSessionRowId(rows, "missing")).toBeNull();
  });
});

describe("sessionTreeIndent", () => {
  it("steps by level and caps a deep branch at each width", () => {
    expect(sessionTreeIndent(0, 320)).toBe(0);
    expect(sessionTreeIndent(2, 320)).toBe(28);
    expect(sessionTreeIndent(8, 320)).toBe(96);
    expect(sessionTreeIndent(8, 768)).toBe(112);
    expect(sessionTreeIndent(8, 1440)).toBe(112);
    expect(sessionTreeIndent(40, 320)).toBe(96);
    expect(sessionTreeIndent(-3, 320)).toBe(0);
    expect(sessionTreeIndent(Number.NaN, Number.NaN)).toBe(0);
  });
});

describe("selectVisibleRoots", () => {
  const roots = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];

  it("previews the newest roots and counts the rest", () => {
    expect(selectVisibleRoots(roots, 6, null)).toEqual({
      roots: ["r1", "r2", "r3", "r4", "r5", "r6"],
      hiddenCount: 1,
    });
  });

  it("pins the selected root into the preview", () => {
    expect(selectVisibleRoots(roots, 3, "r7")).toEqual({
      roots: ["r1", "r2", "r7"],
      hiddenCount: 4,
    });
    expect(selectVisibleRoots(roots, 3, "r2")).toEqual({
      roots: ["r1", "r2", "r3"],
      hiddenCount: 4,
    });
    expect(selectVisibleRoots(roots, 3, "not-there")).toEqual({
      roots: ["r1", "r2", "r3"],
      hiddenCount: 4,
    });
  });

  it("shows everything when the limit is unusable", () => {
    expect(selectVisibleRoots(roots, 0, null)).toEqual({
      roots,
      hiddenCount: 0,
    });
    expect(selectVisibleRoots(roots, Number.POSITIVE_INFINITY, null)).toEqual({
      roots,
      hiddenCount: 0,
    });
  });
});

describe("matchesThreadQuery", () => {
  it("treats an empty query as a match and trims nothing itself", () => {
    expect(matchesThreadQuery(makeThread({ id: "t" }), "")).toBe(true);
    expect(
      matchesThreadQuery(makeThread({ id: "t", title: "Build" }), "build"),
    ).toBe(true);
    expect(
      matchesThreadQuery(makeThread({ id: "t", title: "Build" }), "deploy"),
    ).toBe(false);
  });
});

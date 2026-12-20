/**
 * Lane model tests: grouping, stack ordering, duplicated branches, missing
 * worktrees and the "no PR source" distinction. Pure functions only — no
 * transport, no rendering.
 */

import { describe, expect, it } from "vitest";

import {
  buildLanes,
  orderPullRequestStack,
  primarySession,
} from "./lanesModel";
import {
  laneFailure,
  laneLayoutAt,
  type LanePullRequestRecord,
  type LaneSessionRecord,
  type LaneSnapshot,
  type LaneWorktreeRecord,
} from "./lanesTypes";

function session(overrides: Partial<LaneSessionRecord> = {}): LaneSessionRecord {
  return {
    id: "ses-1",
    title: "Session one",
    status: "idle",
    worktreePath: "/repo/.worktrees/a",
    workspacePath: "/repo",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function worktree(
  overrides: Partial<LaneWorktreeRecord> = {},
): LaneWorktreeRecord {
  return {
    path: "/repo/.worktrees/a",
    branch: "feat/a",
    base: "main",
    ahead: 1,
    behind: 0,
    detached: false,
    statusKnown: true,
    ...overrides,
  };
}

function pr(
  overrides: Partial<LanePullRequestRecord> = {},
): LanePullRequestRecord {
  return {
    number: 1,
    title: "Pull request one",
    url: "https://example.com/pr/1",
    state: "open",
    review: "review-required",
    headRef: "feat/a",
    baseRef: "main",
    ...overrides,
  };
}

function snapshot(overrides: Partial<LaneSnapshot> = {}): LaneSnapshot {
  return {
    sessions: [session()],
    worktrees: [worktree()],
    pullRequests: [],
    ...overrides,
  };
}

describe("laneLayoutAt", () => {
  it("maps the three contract widths to lanes layouts", () => {
    expect(laneLayoutAt(320)).toBe("compact");
    expect(laneLayoutAt(600)).toBe("compact");
    expect(laneLayoutAt(768)).toBe("medium");
    expect(laneLayoutAt(1440)).toBe("wide");
    expect(laneLayoutAt(Number.NaN)).toBe("compact");
  });
});

describe("buildLanes grouping", () => {
  it("groups sessions by worktree and keeps branch facts per lane", () => {
    const build = buildLanes(
      snapshot({
        sessions: [
          session({ id: "a-old", updatedAt: "2026-12-01T00:00:00Z" }),
          session({
            id: "a-new",
            title: "Newer",
            status: "running",
            updatedAt: "2026-12-03T00:00:00Z",
          }),
          session({
            id: "b-1",
            title: "Other lane",
            worktreePath: "/repo/.worktrees/b/",
            updatedAt: "2026-12-02T00:00:00Z",
          }),
        ],
        worktrees: [
          worktree(),
          worktree({
            path: "/repo/.worktrees/b",
            branch: "feat/b",
            base: "feat/a",
            ahead: 2,
            behind: 1,
          }),
        ],
      }),
    );

    expect(build.lanes.map((lane) => lane.key)).toEqual([
      "/repo/.worktrees/a",
      "/repo/.worktrees/b",
    ]);
    const [first, second] = build.lanes;
    expect(first.branch).toBe("feat/a");
    expect(first.base).toBe("main");
    expect(first.ahead).toBe(1);
    expect(first.behind).toBe(0);
    expect(first.sessions.map((item) => item.id)).toEqual(["a-new", "a-old"]);
    expect(primarySession(first)?.id).toBe("a-new");
    expect(second.branch).toBe("feat/b");
    expect(second.base).toBe("feat/a");
    expect(second.ahead).toBe(2);
    expect(second.behind).toBe(1);
    expect(build.conflicts).toEqual([]);
  });

  it("keeps a lane for a session whose worktree was not reported", () => {
    const build = buildLanes(
      snapshot({
        sessions: [
          session({ id: "gone", worktreePath: "/repo/.worktrees/gone" }),
        ],
        worktrees: [],
      }),
    );
    expect(build.lanes).toHaveLength(1);
    expect(build.lanes[0]).toMatchObject({
      worktreePath: "/repo/.worktrees/gone",
      missingWorktree: true,
      statusUnavailable: true,
      branch: null,
      base: null,
      ahead: null,
      behind: null,
    });
  });

  it("groups sessions without a worktree as an unattached lane", () => {
    const build = buildLanes(
      snapshot({
        sessions: [
          session({ id: "root", worktreePath: null, workspacePath: "/repo" }),
        ],
        worktrees: [],
      }),
    );
    expect(build.lanes).toHaveLength(1);
    expect(build.lanes[0]).toMatchObject({
      key: "workspace:/repo",
      unattached: true,
      worktreePath: null,
      branch: null,
    });
  });

  it("flags a branch checked out in two worktrees instead of merging them", () => {
    const build = buildLanes(
      snapshot({
        sessions: [
          session({ id: "a", worktreePath: "/repo/.worktrees/a" }),
          session({ id: "b", worktreePath: "/repo/.worktrees/b" }),
        ],
        worktrees: [
          worktree(),
          worktree({ path: "/repo/.worktrees/b", branch: "feat/a" }),
        ],
        pullRequests: [pr()],
      }),
    );
    expect(build.lanes).toHaveLength(2);
    expect(build.conflicts).toContain(
      "Branch feat/a is checked out in 2 worktrees.",
    );
    expect(build.lanes[0].conflicts).toHaveLength(2);
    // An ambiguous head branch must not put the PR on both lanes.
    expect(build.lanes[0].pullRequests).toEqual([]);
    expect(build.lanes[1].pullRequests).toEqual([]);
    expect(
      build.conflicts.some((conflict) =>
        conflict.startsWith("Pull request #1 is not attached"),
      ),
    ).toBe(true);
  });

  it("merges duplicate worktree records and reports a branch disagreement", () => {
    const build = buildLanes(
      snapshot({
        sessions: [session()],
        worktrees: [
          worktree(),
          worktree({ path: "/repo/.worktrees/a/", branch: "feat/other" }),
        ],
      }),
    );
    expect(build.lanes).toHaveLength(1);
    expect(build.lanes[0].branch).toBeNull();
    expect(build.conflicts[0]).toContain("different branches");
  });

  it("ignores malformed records and counts them", () => {
    const build = buildLanes(
      snapshot({
        sessions: [
          { id: "", title: "no id" },
          session({ id: "ok" }),
        ] as LaneSessionRecord[],
        worktrees: [
          { path: "" } as LaneWorktreeRecord,
          worktree(),
        ],
        pullRequests: [
          { number: "not-a-number" } as unknown as LanePullRequestRecord,
          pr(),
        ],
      }),
    );
    expect(build.discarded).toBe(3);
    expect(build.lanes).toHaveLength(1);
    expect(build.lanes[0].pullRequests).toHaveLength(1);
  });

  it("distinguishes an unavailable PR source from an empty stack", () => {
    const unavailable = buildLanes(snapshot({ pullRequests: null }));
    expect(unavailable.lanes[0].stackSource).toBe("unavailable");
    expect(unavailable.lanes[0].pullRequests).toEqual([]);

    const empty = buildLanes(snapshot({ pullRequests: [] }));
    expect(empty.lanes[0].stackSource).toBe("reported");
    expect(empty.lanes[0].pullRequests).toEqual([]);
  });
});

describe("pull request stack order", () => {
  it("orders a shuffled stack bottom first through base/head links", () => {
    const ordered = orderPullRequestStack([
      pr({ number: 3, headRef: "feat/c", baseRef: "feat/b" }),
      pr({ number: 1, headRef: "feat/a", baseRef: "main" }),
      pr({ number: 2, headRef: "feat/b", baseRef: "feat/a" }),
    ]);
    expect(ordered.stack.map((item) => item.number)).toEqual([1, 2, 3]);
    expect(ordered.incomplete).toBe(false);
  });

  it("appends an unorderable cycle deterministically and says so", () => {
    const ordered = orderPullRequestStack([
      pr({ number: 2, headRef: "feat/b", baseRef: "feat/a" }),
      pr({ number: 1, headRef: "feat/a", baseRef: "feat/b" }),
    ]);
    expect(ordered.stack.map((item) => item.number)).toEqual([1, 2]);
    expect(ordered.incomplete).toBe(true);
  });

  it("keeps two independent roots deterministic", () => {
    const ordered = orderPullRequestStack([
      pr({ number: 5, headRef: "feat/c", baseRef: "main" }),
      pr({ number: 4, headRef: "feat/d", baseRef: "release" }),
    ]);
    expect(ordered.stack.map((item) => item.number)).toEqual([4, 5]);
    expect(ordered.incomplete).toBe(false);
  });

  it("gives a lane its downstack PRs in bottom-first order", () => {
    const build = buildLanes(
      snapshot({
        sessions: [session({ worktreePath: "/repo/.worktrees/c" })],
        worktrees: [
          worktree({
            path: "/repo/.worktrees/c",
            branch: "feat/c",
            base: "feat/b",
          }),
        ],
        pullRequests: [
          pr({ number: 10, headRef: "feat/c", baseRef: "feat/b" }),
          pr({ number: 9, headRef: "feat/b", baseRef: "feat/a" }),
          pr({ number: 8, headRef: "feat/a", baseRef: "main" }),
          pr({ number: 99, headRef: "feat/unrelated", baseRef: "main" }),
        ],
      }),
    );
    expect(build.lanes[0].pullRequests.map((item) => item.number)).toEqual([
      8, 9, 10,
    ]);
    expect(build.lanes[0].stackIncomplete).toBe(false);
  });
});

describe("laneFailure", () => {
  it("maps transport offline codes to offline and everything else to error", () => {
    expect(laneFailure({ code: "DISCONNECTED", message: "gone" })).toEqual({
      kind: "offline",
      message: "gone",
    });
    expect(laneFailure(new Error("boom"))).toEqual({
      kind: "error",
      message: "boom",
    });
    expect(laneFailure(null)).toEqual({
      kind: "error",
      message: "The lane data could not be read.",
    });
  });
});
